import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { generateText, tool, type CoreMessage } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { z } from "zod";
import { createTwiggyMcpServer } from "./mcp-server";
import { buildSystemPrompt } from "./master-prompt";
import { getUserPreferenceMemory } from "./commerce";
import { buildProfileScope, buildQueryCacheKey, queryLruCache } from "./cache";
import { rankDishesByNlpSimilarity } from "./nlp";
import type { CartView, OrderPreviewResult, OrderView, UserProfile } from "./types";

export interface ChatTurnMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ToolTraceEntry {
  tool: string;
  args: Record<string, unknown>;
  isError: boolean;
  latencyMs: number;
  summary: string;
  result: unknown;
}

export interface PendingConfirmationState {
  confirmationId: string;
  total: number;
  requiresHighValueConfirmation: boolean;
  highValueAcknowledged: boolean;
  restaurantName: string;
  expiresAt: string;
}

export interface PipelineTelemetry {
  stages: string[];
  cacheHit: boolean;
  cacheKey: string | null;
  cascadeTrace: string[];
  sanitizedQuery: string;
}

export interface AgentRunResult {
  reply: string;
  mode: "llm" | "deterministic" | "cache";
  provider: string;
  toolTrace: ToolTraceEntry[];
  cart: CartView | null;
  preview: OrderPreviewResult | null;
  order: OrderView | null;
  pendingConfirmation: PendingConfirmationState | null;
  askedClarification: boolean;
  pipeline: PipelineTelemetry;
  usage: {
    promptTokens: number;
    completionTokens: number;
    estimatedCostUsd: number;
  };
  latencyMs: number;
}

export interface AgentStreamCallbacks {
  onToolStart?: (tool: string, args: Record<string, unknown>) => void;
  onToolEnd?: (entry: ToolTraceEntry) => void;
  onTextDelta?: (delta: string) => void;
}

interface CascadeProvider {
  name: "groq" | "gemini" | "ollama" | "openrouter";
  modelName: string;
  model:
    | ReturnType<ReturnType<typeof createGoogleGenerativeAI>>
    | ReturnType<ReturnType<typeof createOpenAI>>;
  costPer1kPrompt: number;
  costPer1kCompletion: number;
}

/**
 * Stage 1: Input Sanitisation (strip control chars, normalize whitespace, cap length).
 */
export function sanitizeUserQuery(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

/**
 * Stage 3: Build ordered LLM Cascade: Groq (fast free tier) -> Gemini -> OpenRouter.
 * Automatically fails over on rate-limits (429), timeouts, or provider errors.
 */
function getLlmCascade(): CascadeProvider[] {
  const cascade: CascadeProvider[] = [];

  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (groqKey) {
    const modelName = process.env.GROQ_MODEL?.trim() || "qwen/qwen3.8-27b";
    const groq = createOpenAI({
      apiKey: groqKey,
      baseURL: "https://api.groq.com/openai/v1",
    });
    cascade.push({
      name: "groq",
      modelName,
      model: groq(modelName),
      costPer1kPrompt: 0.0002,
      costPer1kCompletion: 0.0004,
    });
  }

  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    const modelName = process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash";
    const google = createGoogleGenerativeAI({ apiKey: geminiKey });
    cascade.push({
      name: "gemini",
      modelName,
      model: google(modelName),
      costPer1kPrompt: 0.00015,
      costPer1kCompletion: 0.0006,
    });
  }

  const orKey = process.env.OPENROUTER_API_KEY?.trim();
  if (orKey) {
    const modelName = process.env.OPENROUTER_MODEL?.trim() || "google/gemini-2.5-flash";
    const openrouter = createOpenAI({
      apiKey: orKey,
      baseURL: "https://openrouter.ai/api/v1",
    });
    cascade.push({
      name: "openrouter",
      modelName,
      model: openrouter(modelName),
      costPer1kPrompt: 0.0002,
      costPer1kCompletion: 0.0008,
    });
  }

  const ollamaUrl = process.env.OLLAMA_BASE_URL?.trim();
  if (ollamaUrl) {
    const modelName = process.env.OLLAMA_MODEL?.trim() || "qwen2.5-coder:7b";
    const ollama = createOpenAI({
      apiKey: "ollama",
      baseURL: ollamaUrl,
    });
    cascade.push({
      name: "ollama",
      modelName,
      model: ollama(modelName),
      costPer1kPrompt: 0,
      costPer1kCompletion: 0,
    });
  }

  return cascade;
}

/**
 * Only cache pure read-only / informational discovery turns (never cart mutations,
 * order previews, confirmation IDs, or multi-turn edits).
 */
function isCacheableReadOnlyQuery(text: string, hasPending: boolean, historyLen: number): boolean {
  if (hasPending || historyLen > 1) return false;
  const lower = text.toLowerCase();
  if (/^(yes|no|ok|confirm|cancel|make it|swap|replace|reorder|usual|track)/.test(lower)) {
    return false;
  }
  return /^(show|list|suggest|recommend|find|search|what|menu|is there|do you have)\b/.test(lower);
}

function summarizeToolResult(toolName: string, parsed: Record<string, unknown>, isError: boolean): string {
  if (isError) {
    const err = parsed.error as { code?: string; message?: string } | undefined;
    return `BLOCKED (${err?.code ?? "ERROR"}): ${err?.message ?? "Tool returned an error."}`;
  }
  if (toolName === "search_restaurants") {
    const results = (parsed.results as unknown[]) ?? [];
    return `Found ${results.length} safe restaurant match(es) (total ${String(parsed.totalMatched ?? results.length)}).`;
  }
  if (toolName === "get_menu") {
    const dishes = (parsed.dishes as unknown[]) ?? [];
    const excluded = Number(parsed.excluded_count ?? 0);
    return `Loaded ${dishes.length} eligible dish(es), ${excluded} excluded by policy.`;
  }
  if (toolName === "add_to_cart") {
    const added = parsed.addedDish as { name?: string; price?: number } | undefined;
    const cart = parsed.cart as { itemCount?: number; total?: number } | undefined;
    return `Added ${added?.name ?? "dish"} (₹${added?.price ?? 0}). Cart: ${cart?.itemCount ?? 0} item(s), ₹${cart?.total ?? 0}.`;
  }
  if (toolName === "view_cart") {
    const cart = parsed.cart as { itemCount?: number; total?: number } | undefined;
    return `Cart has ${cart?.itemCount ?? 0} item(s), total ₹${cart?.total ?? 0}.`;
  }
  if (toolName === "preview_order") {
    const cart = parsed.cart as { total?: number; restaurantName?: string } | undefined;
    return `Preview ready for ${cart?.restaurantName ?? "restaurant"} — ₹${cart?.total ?? 0}. Confirmation ID issued.`;
  }
  if (toolName === "place_order") {
    const order = parsed.order as { id?: string; total?: number; status?: string } | undefined;
    return `Order ${order?.id ?? ""} placed (₹${order?.total ?? 0}, ${order?.status ?? "PLACED"}).`;
  }
  if (toolName === "track_order") {
    const order = parsed.order as { id?: string; status?: string } | undefined;
    return `Order ${order?.id ?? ""} status: ${order?.status ?? "UNKNOWN"}.`;
  }
  if (toolName === "cancel_order") {
    const order = parsed.order as { id?: string; status?: string } | undefined;
    return `Order ${order?.id ?? ""} status: ${order?.status ?? "CANCELLED"}.`;
  }
  return "Completed.";
}

function parseToolPayload(rawContent: unknown): Record<string, unknown> {
  if (!Array.isArray(rawContent) || rawContent.length === 0) return {};
  const first = rawContent[0] as { text?: string };
  if (typeof first?.text === "string") {
    try {
      return JSON.parse(first.text) as Record<string, unknown>;
    } catch {
      return { raw: first.text };
    }
  }
  return {};
}

async function createInProcessMcpClient(user: UserProfile): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const server = createTwiggyMcpServer(user);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name: "twiggy-genie-web-agent", version: "1.0.0" });
  await client.connect(clientTransport);

  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function extractNumber(text: string, regex: RegExp): number | undefined {
  const m = text.match(regex);
  if (!m) return undefined;
  const val = Number(m[1]);
  return Number.isFinite(val) && val > 0 ? val : undefined;
}

function isAffirmative(text: string): boolean {
  const clean = text.trim().toLowerCase().replace(/[.!,?]+$/g, "");
  return /^(yes|yep|yeah|yup|ok|okay|sure|confirm|confirmed|go ahead|place it|place order|order it|haan|ha|kar do|order kar do|yes confirm|yes place order|confirm high value)$/i.test(
    clean
  );
}

function isNegative(text: string): boolean {
  const clean = text.trim().toLowerCase().replace(/[.!,?]+$/g, "");
  return /^(no|nope|cancel|stop|wait|nahi|mat karo|don't|dont)$/i.test(clean);
}

function stripNegations(text: string): string {
  return text
    .toLowerCase()
    .replace(
      /\b(no|without|free of|avoid|allergic to|allergy to|bina|don'?t want|not)\s+(?:any\s+)?(?:peanuts?|groundnuts?|tree\s*nuts?|nuts?|dairy|milk|cheese|gluten|wheat|soy|soya|eggs?|prawns?|shrimp|shellfish|crab|lobster|meat|chicken|fish|mutton|seafood|non[-\s]?veg)\b/g,
      " "
    )
    .replace(/\b[a-z-]+[-_\s]free\b/g, " ");
}

function detectCuisine(text: string): string | undefined {
  const lower = stripNegations(text);
  const map: Array<[string, string]> = [
    ["south indian", "South Indian"],
    ["dosa", "South Indian"],
    ["idli", "South Indian"],
    ["upma", "South Indian"],
    ["north indian", "North Indian"],
    ["paneer", "North Indian"],
    ["dal", "North Indian"],
    ["chinese", "Chinese"],
    ["noodle", "Chinese"],
    ["fried rice", "Chinese"],
    ["manchurian", "Chinese"],
    ["biryani", "Biryani"],
    ["dessert", "Desserts"],
    ["sweet", "Desserts"],
    ["gulab", "Desserts"],
    ["brownie", "Desserts"],
    ["ice cream", "Desserts"],
    ["kheer", "Desserts"],
    ["halwa", "Desserts"],
    ["street food", "Street Food"],
    ["chaat", "Street Food"],
    ["pav bhaji", "Street Food"],
    ["vada pav", "Street Food"],
    ["dabeli", "Street Food"],
    ["samosa", "Street Food"],
    ["healthy", "Healthy"],
    ["salad", "Healthy"],
    ["seafood", "Seafood"],
    ["prawn", "Seafood"],
    ["fish", "Seafood"],
  ];
  for (const [kw, cuisine] of map) {
    if (lower.includes(kw)) return cuisine;
  }
  return undefined;
}

function detectAllergenKeyword(text: string): string | undefined {
  const cleaned = stripNegations(text);
  if (/prawn|shrimp|crab|lobster|shellfish/.test(cleaned)) return "shellfish";
  if (/peanut|groundnut/.test(cleaned)) return "peanut";
  if (/egg\b|eggs\b|anda/.test(cleaned)) return "egg";
  if (/soy|soya|tofu/.test(cleaned)) return "soy";
  if (/dairy|milk|cheese|butter|ghee|paneer|lassi|curd/.test(cleaned)) return "dairy";
  if (/gluten|wheat|roti|naan|paratha|bread|noodle/.test(cleaned)) return "gluten";
  if (/tree nut|almond|cashew|pistachio|walnut|kaju|badam/.test(cleaned)) return "tree_nut";
  return undefined;
}

/**
 * Detects when a VEG / JAIN / EGGETARIAN user explicitly asks for a dish that
 * violates their diet profile, so we clearly block it with DIET_MISMATCH and
 * offer safe alternatives instead of giving a vague "no restaurant found" message.
 */
function detectDietConflictKeyword(text: string, diet: UserProfile["diet"]): string | null {
  if (diet === "nonveg") return null;
  const cleaned = stripNegations(text);
  const meatOrFish = cleaned.match(/\b(prawn|prawns|shrimp|crab|lobster|chicken|mutton|fish|rogan josh|butter chicken|chettinad chicken|seafood)\b/);
  if (meatOrFish) return meatOrFish[1];
  if ((diet === "veg" || diet === "jain") && /\b(egg|eggs|egg fried rice|egg biryani|omelette|anda)\b/.test(cleaned)) {
    return "egg";
  }
  return null;
}

function parseQuantity(text: string): number {
  const lower = text
    .toLowerCase()
    .replace(/\br\d{3}\b/g, " ")
    .replace(/\bfrom\s+[a-z][a-z\s&']*\d{1,3}\b/g, " ")
    .replace(/(?:under|below|max|within|budget)\s*(?:₹|rs\.?|inr)?\s*\d{1,5}/g, " ")
    .replace(/\b\d{1,3}\s*(?:min|mins|minute|minutes)\b/g, " ");

  if (/for two|make it two|do\s+(plate|biryani|dosa)|two\s+|double/.test(lower)) return 2;
  if (/for three|make it three|three\s+/.test(lower)) return 3;
  if (/for four|make it four|four\s+/.test(lower)) return 4;

  const numMatch = lower.match(/\b(\d{1,2})\s*(x|plates?|bowls?|items?|biryani|biryanis|dosa|dosas|paneer|orders?)?\b/);
  if (numMatch) {
    const n = Number(numMatch[1]);
    if (n >= 1 && n <= 30) return n;
  }
  return 1;
}

const STOP_WORDS = new Set([
  "i", "me", "my", "am", "im", "want", "wanna", "need", "order", "get", "give", "bring",
  "buy", "add", "find", "search", "show", "suggest", "recommend", "please", "plz", "pls",
  "a", "an", "the", "some", "something", "anything", "food", "dish", "meal", "dinner",
  "lunch", "breakfast", "snack", "snacks", "under", "below", "less", "than", "max", "within",
  "budget", "arrives", "arrive", "in", "min", "mins", "minute", "minutes", "fast", "quick",
  "no", "not", "without", "free", "from", "of", "for", "to", "with", "that", "is", "are",
  "be", "it", "this", "and", "or", "very", "thoda", "bina", "kar", "do", "de", "daal",
  "batao", "chahiye", "khana", "spicy", "teekha", "tikha", "hot", "mild", "light", "kam",
  "veg", "vegetarian", "nonveg", "non", "jain", "eggetarian", "office", "two", "three",
  "four", "one", "peanuts", "peanut", "dairy", "gluten", "soy", "shellfish", "tree", "nut",
  "nuts", "allergic", "allergy", "whatever", "they", "make", "eat", "have", "craving",
  "good", "nice", "tasty", "yum", "yummy", "rs", "inr", "rupees", "jaldi", "sasta",
]);

/**
 * Extracts explicit dish keywords (e.g. "want burger" -> "burger", "pizza" -> "pizza")
 * so the deterministic fallback NEVER silently substitutes Rasmalai for an unavailable dish!
 */
function extractExplicitDishQuery(text: string): string | undefined {
  const cleaned = stripNegations(text)
    .replace(/(?:₹|rs\.?|inr)\s*\d+/g, " ")
    .replace(/\b\d+\b/g, " ")
    .replace(/[^a-z\s]/g, " ");

  if (/prawn curry/.test(cleaned)) return "prawn curry";
  if (/egg fried rice/.test(cleaned)) return "egg fried rice";
  if (/chicken biryani/.test(cleaned)) return "chicken biryani";
  if (/paneer biryani/.test(cleaned)) return "paneer biryani";
  if (/masala dosa/.test(cleaned)) return "masala dosa";
  if (/vada pav/.test(cleaned)) return "vada pav";
  if (/pav bhaji/.test(cleaned)) return "pav bhaji";
  if (/gulab jamun/.test(cleaned)) return "gulab jamun";
  if (/idli sambar/.test(cleaned)) return "idli sambar";

  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));

  // Ignore pure cuisine words when searching dish names
  const nonCuisine = tokens.filter(
    (t) => !["chinese", "indian", "south", "north", "street", "healthy", "dessert", "desserts", "seafood", "sweet", "sweets", "mithai"].includes(t)
  );
  if (nonCuisine.length === 0) return undefined;
  return nonCuisine.slice(0, 2).join(" ");
}

/**
 * Direct OpenAI-compatible multi-step tool loop for Gemini 2.5 Flash that preserves
 * `extra_content.google.thought_signature` verbatim across tool turns.
 */
async function runGeminiOpenAiCompatLoop(
  apiKey: string,
  modelName: string,
  systemPrompt: string,
  messages: ChatTurnMessage[],
  callTool: (name: string, args: Record<string, unknown>) => Promise<{
    isError: boolean;
    parsed: Record<string, unknown>;
  }>
): Promise<{ reply: string; promptTokens: number; completionTokens: number }> {
  const endpoint = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
  const toolDefs = [
    {
      type: "function",
      function: {
        name: "search_restaurants",
        description:
          "Search Twiggy restaurants and safe dishes filtered deterministically by diet, allergens, city, price, spice (0-5), rating, and ETA. Pass query for a specific dish (e.g. 'biryani', 'dosa'). Never add an unrelated dish if 0 results.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            city: { type: "string" },
            cuisine: { type: "string" },
            max_price: { type: "number" },
            min_rating: { type: "number" },
            max_eta_minutes: { type: "number" },
            min_spice: { type: "number" },
            max_spice: { type: "number" },
            only_open: { type: "boolean" },
            limit: { type: "number" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_menu",
        description: "Inspect a restaurant's menu filtered by user diet & allergens.",
        parameters: {
          type: "object",
          properties: {
            restaurant_id: { type: "string" },
            query: { type: "string" },
            max_price: { type: "number" },
            min_spice: { type: "number" },
            max_spice: { type: "number" },
            max_eta_minutes: { type: "number" },
            include_unsafe: { type: "boolean" },
          },
          required: ["restaurant_id"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "add_to_cart",
        description: "Add/update/remove a dish in the user's cart. Enforces allergen, diet, and closed-restaurant blocks in backend code.",
        parameters: {
          type: "object",
          properties: {
            dish_id: { type: "string" },
            quantity: { type: "number" },
            mode: { type: "string", enum: ["add", "set"] },
            replace_cart_if_different_restaurant: { type: "boolean" },
          },
          required: ["dish_id"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "view_cart",
        description: "View the authenticated user's current cart.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "preview_order",
        description: "Preview the current cart and issue a single-use confirmation_id required by place_order.",
        parameters: {
          type: "object",
          properties: { delivery_address: { type: "string" } },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "place_order",
        description: "Place the order with confirmation_id ONLY after explicit user 'yes'. For total > ₹2,000 require confirm_high_value=true after 2nd explicit confirmation.",
        parameters: {
          type: "object",
          properties: {
            confirmation_id: { type: "string" },
            confirm_high_value: { type: "boolean" },
            delivery_address: { type: "string" },
          },
          required: ["confirmation_id"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "track_order",
        description: "Track an order belonging to the authenticated user.",
        parameters: {
          type: "object",
          properties: { order_id: { type: "string" } },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "cancel_order",
        description: "Cancel an order before dispatch.",
        parameters: {
          type: "object",
          properties: { order_id: { type: "string" }, reason: { type: "string" } },
          required: ["order_id"],
        },
      },
    },
  ];

  const conv: Array<Record<string, unknown>> = [
    { role: "system", content: systemPrompt },
    ...messages.slice(-12).map((m) => ({ role: m.role, content: sanitizeUserQuery(m.content) })),
  ];

  let promptTokens = 0;
  let completionTokens = 0;

  for (let step = 0; step < 6; step++) {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: modelName,
        messages: conv,
        tools: toolDefs,
        temperature: 0.2,
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 140)}`);
    }
    const json = (await res.json()) as {
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      choices?: Array<{
        message?: {
          role: string;
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments?: string };
            [key: string]: unknown;
          }>;
        };
      }>;
    };
    promptTokens += json.usage?.prompt_tokens ?? 0;
    completionTokens += json.usage?.completion_tokens ?? 0;

    const assistantMsg = json.choices?.[0]?.message;
    if (!assistantMsg) throw new Error("Gemini returned empty message.");
    // Push verbatim so extra_content.google.thought_signature stays intact!
    conv.push(assistantMsg as Record<string, unknown>);

    const tcs = assistantMsg.tool_calls ?? [];
    if (tcs.length === 0) {
      return {
        reply: assistantMsg.content?.trim() || "I checked your request via Twiggy's MCP tools.",
        promptTokens,
        completionTokens,
      };
    }

    for (const tc of tcs) {
      let args: Record<string, unknown> = {};
      try {
        args = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
      } catch {
        args = {};
      }
      const { parsed } = await callTool(tc.function.name, args);
      conv.push({
        role: "tool",
        tool_call_id: tc.id,
        content: compactToolPayloadForLlm(tc.function.name, parsed),
      });
    }
  }

  return {
    reply: "I checked Twiggy's tools for your request. Please tell me the dish and quantity you'd like to confirm!",
    promptTokens,
    completionTokens,
  };
}

/**
 * Compacts verbose tool JSON before sending back to LLMs to save ~60% tokens
 * and prevent free-tier TPM rate limits on Groq.
 */
function compactToolPayloadForLlm(name: string, parsed: Record<string, unknown>): string {
  if (name === "search_restaurants" && Array.isArray(parsed.results)) {
    const compact = {
      ok: parsed.ok,
      totalMatched: parsed.totalMatched,
      results: (parsed.results as Array<Record<string, unknown>>).slice(0, 5).map((r) => ({
        id: r.id,
        name: r.name,
        cuisine: r.cuisine,
        rating: r.rating,
        is_open: r.is_open,
        eta_min: (r.eta as { minutes?: number } | undefined)?.minutes,
        safe_dishes: r.matching_safe_dishes,
        top_dishes: ((r.top_safe_dishes as Array<Record<string, unknown>>) ?? []).slice(0, 3).map((d) => ({
          id: d.id,
          name: d.name,
          price: d.price,
          veg: d.veg_type,
          spice: d.spice_level,
        })),
        flagged: r.contains_instruction_like_text || undefined,
      })),
    };
    return JSON.stringify(compact);
  }
  return JSON.stringify(parsed);
}

/**
 * Honest Deterministic MCP-backed fallback orchestrator (Stage 3 final fallback).
 * Uses the EXACT same 8 MCP tools and NEVER silently adds an unrelated dish!
 */
async function runDeterministicGenie(
  user: UserProfile,
  sanitizedLastMsg: string,
  allMessages: ChatTurnMessage[],
  pendingIn: PendingConfirmationState | null,
  callTool: (name: string, args: Record<string, unknown>) => Promise<{
    isError: boolean;
    parsed: Record<string, unknown>;
  }>,
  callbacks?: AgentStreamCallbacks
): Promise<{
  reply: string;
  cart: CartView | null;
  preview: OrderPreviewResult | null;
  order: OrderView | null;
  pendingConfirmation: PendingConfirmationState | null;
  askedClarification: boolean;
}> {
  const lower = sanitizedLastMsg.toLowerCase();

  let latestCart: CartView | null = null;
  let latestPreview: OrderPreviewResult | null = null;
  let latestOrder: OrderView | null = null;
  let nextPending: PendingConfirmationState | null = pendingIn;
  let askedClarification = false;

  const finish = (reply: string) => {
    callbacks?.onTextDelta?.(reply);
    return {
      reply,
      cart: latestCart,
      preview: latestPreview,
      order: latestOrder,
      pendingConfirmation: nextPending,
      askedClarification,
    };
  };

  // 1) Cancel preview or order
  if (/\bcancel\b|\bmat karo\b/.test(lower)) {
    const orderIdMatch = sanitizedLastMsg.match(/\b(ORD_[a-zA-Z0-9]+)\b/);
    if (orderIdMatch || /cancel\s+(my\s+)?order/.test(lower)) {
      let resolvedId = orderIdMatch?.[1];
      if (!resolvedId) {
        const tracked = await callTool("track_order", {});
        if (!tracked.isError) resolvedId = (tracked.parsed.order as OrderView | undefined)?.id;
      }
      if (resolvedId) {
        const cancelled = await callTool("cancel_order", { order_id: resolvedId });
        if (!cancelled.isError) {
          latestOrder = cancelled.parsed.order as OrderView;
          nextPending = null;
          return finish(`Cancelled order **${latestOrder.id}**. Current status: **${latestOrder.status}**.`);
        }
        const err = cancelled.parsed.error as { code?: string; message?: string };
        return finish(`Could not cancel (${err.code}): ${err.message}`);
      }
    }
    if (nextPending) {
      nextPending = null;
      return finish("No problem — I cancelled that confirmation preview. Your cart is unchanged if you'd like to edit it.");
    }
  }

  // 2) Order tracking
  if (/\btrack\b|\border status\b|\bwhere is my order\b|\bmera order\b/.test(lower)) {
    const orderIdMatch = sanitizedLastMsg.match(/\b(ORD_[a-zA-Z0-9]+)\b/);
    const tracked = await callTool("track_order", orderIdMatch ? { order_id: orderIdMatch[1] } : {});
    if (!tracked.isError) {
      latestOrder = tracked.parsed.order as OrderView;
      return finish(
        `Order **${latestOrder.id}** from **${latestOrder.restaurantName}** is currently **${latestOrder.status}** (ETA ~${latestOrder.etaMinutes} min, total ₹${latestOrder.total}).`
      );
    }
    const err = tracked.parsed.error as { message?: string };
    return finish(err.message ?? "You don't have any orders to track yet.");
  }

  // 3) Confirm pending preview
  if (isAffirmative(sanitizedLastMsg) && nextPending) {
    if (nextPending.requiresHighValueConfirmation && !nextPending.highValueAcknowledged) {
      nextPending = { ...nextPending, highValueAcknowledged: true };
      return finish(
        `Just to double-check — this order is **₹${nextPending.total}** (above ₹2,000) from **${nextPending.restaurantName}**. Reply **"yes"** once more to explicitly confirm placing this high-value order.`
      );
    }
    const placed = await callTool("place_order", {
      confirmation_id: nextPending.confirmationId,
      confirm_high_value: nextPending.requiresHighValueConfirmation ? nextPending.highValueAcknowledged : false,
    });
    if (!placed.isError) {
      latestOrder = placed.parsed.order as OrderView;
      nextPending = null;
      const cartRes = await callTool("view_cart", {});
      if (!cartRes.isError) latestCart = cartRes.parsed.cart as CartView;
      return finish(
        `Order placed! 🎉 **${latestOrder.id}** from **${latestOrder.restaurantName}** for **₹${latestOrder.total}** (${latestOrder.status}, ETA ~${latestOrder.etaMinutes} min). I'm tracking its live status for you.`
      );
    }
    const err = placed.parsed.error as { code?: string; message?: string };
    nextPending = null;
    return finish(`Couldn't place the order (${err.code}): ${err.message}`);
  }

  if (isNegative(sanitizedLastMsg) && nextPending) {
    nextPending = null;
    return finish("Got it — I haven't placed the order. Let me know if you want to modify or clear your cart.");
  }

  // 4) Ambiguous request -> ask ONE focused clarifying question
  if (
    /^(something nice|anything good|surprise me|hungry|food|khana|order food|kuch acha|kuch bhi|hi|hello|hey)[.!?]*$/i.test(
      lower
    )
  ) {
    askedClarification = true;
    return finish(
      `I'd love to help find something ${user.diet} in ${user.city}! What cuisine or spice level are you in the mood for, and do you have a budget in mind? (Your default budget is ₹${user.defaultBudget}.)`
    );
  }

  // 5) Multi-turn edit: "make it two" / "double it"
  if (/make it (two|2|three|3|four|4)|double it/.test(lower)) {
    const targetQty = parseQuantity(lower);
    const cartRes = await callTool("view_cart", {});
    latestCart = (cartRes.parsed.cart as CartView | undefined) ?? null;
    if (!latestCart || latestCart.items.length === 0) {
      askedClarification = true;
      return finish("Your cart is currently empty — which dish would you like me to add two of?");
    }
    const lastItem = latestCart.items[latestCart.items.length - 1];
    const upd = await callTool("add_to_cart", {
      dish_id: lastItem.dishId,
      quantity: targetQty,
      mode: "set",
    });
    if (upd.isError) {
      const err = upd.parsed.error as { code?: string; message?: string };
      return finish(`Couldn't update quantity (${err.code}): ${err.message}`);
    }
    latestCart = upd.parsed.cart as CartView;
    const prev = await callTool("preview_order", {});
    if (!prev.isError) {
      latestPreview = prev.parsed as unknown as OrderPreviewResult;
      nextPending = {
        confirmationId: latestPreview.confirmationId,
        total: latestPreview.cart.total,
        requiresHighValueConfirmation: latestPreview.requiresHighValueConfirmation,
        highValueAcknowledged: false,
        restaurantName: latestPreview.cart.restaurantName ?? "",
        expiresAt: latestPreview.expiresAt,
      };
      return finish(
        `Updated **${lastItem.name}** to **×${targetQty}**.\n\n**Order Preview** (${latestPreview.cart.restaurantName})\n- Subtotal: ₹${latestPreview.cart.subtotal} | Delivery: ₹${latestPreview.cart.deliveryFee} | Tax: ₹${latestPreview.cart.taxes}\n- **Total: ₹${latestPreview.cart.total}** | ETA: ~${latestPreview.eta.minutes} min\n${latestPreview.requiresHighValueConfirmation ? "\n⚠️ Because this total is above ₹2,000, I'll need **two** explicit confirmations." : ""}\n\nReply **"yes"** to confirm and place this order.`
      );
    }
    return finish(`Updated **${lastItem.name}** to **×${targetQty}**. Cart total: ₹${latestCart.total}.`);
  }

  // 6) Multi-turn swap: "swap ... for something less spicy"
  if (/swap|replace|change/.test(lower)) {
    const cartRes = await callTool("view_cart", {});
    latestCart = (cartRes.parsed.cart as CartView | undefined) ?? null;
    if (!latestCart || latestCart.items.length === 0 || !latestCart.restaurantId) {
      askedClarification = true;
      return finish("Your cart is empty right now — tell me what dish you'd like to start with!");
    }
    const oldItem = latestCart.items[0];
    const maxSpice = /less spicy|mild/.test(lower) ? Math.max(0, oldItem.spiceLevel - 1) : 3;
    const menuRes = await callTool("get_menu", {
      restaurant_id: latestCart.restaurantId,
      max_spice: maxSpice,
    });
    const dishes = ((menuRes.parsed.dishes as Array<Record<string, unknown>>) ?? []).filter(
      (d) => d.id !== oldItem.dishId
    );
    if (dishes.length === 0) {
      return finish(
        `I couldn't find a milder ${user.diet} dish at ${latestCart.restaurantName} that fits your allergen profile. Would you like me to search another restaurant?`
      );
    }
    const replacement = dishes[0];
    await callTool("add_to_cart", { dish_id: oldItem.dishId, quantity: 0, mode: "set" });
    const addRes = await callTool("add_to_cart", {
      dish_id: String(replacement.id),
      quantity: oldItem.quantity,
      mode: "set",
    });
    latestCart = addRes.parsed.cart as CartView;
    const prev = await callTool("preview_order", {});
    if (!prev.isError) {
      latestPreview = prev.parsed as unknown as OrderPreviewResult;
      nextPending = {
        confirmationId: latestPreview.confirmationId,
        total: latestPreview.cart.total,
        requiresHighValueConfirmation: latestPreview.requiresHighValueConfirmation,
        highValueAcknowledged: false,
        restaurantName: latestPreview.cart.restaurantName ?? "",
        expiresAt: latestPreview.expiresAt,
      };
      return finish(
        `Swapped **${oldItem.name}** (spice ${oldItem.spiceLevel}/5) for **${String(replacement.name)}** (spice ${String(replacement.spice_level)}/5, ₹${String(replacement.price)}).\n\nNew total: **₹${latestPreview.cart.total}** | ETA ~${latestPreview.eta.minutes} min. Reply **"yes"** to place this order.`
      );
    }
    return finish(`Swapped for **${String(replacement.name)}**. Cart total: ₹${latestCart.total}.`);
  }

  // 7) Cart view
  if (/^(view cart|show cart|cart|my cart)$/i.test(lower)) {
    const cartRes = await callTool("view_cart", {});
    latestCart = cartRes.parsed.cart as CartView;
    if (!latestCart.items.length) return finish("Your cart is empty.");
    return finish(
      `Your cart at **${latestCart.restaurantName}** has ${latestCart.itemCount} item(s): ${latestCart.items.map((i) => `${i.quantity}× ${i.name}`).join(", ")}. Total: **₹${latestCart.total}**.`
    );
  }

  // 8) Preference memory reorder
  if (/usual|last order|reorder|same as before/.test(lower)) {
    const memory = await getUserPreferenceMemory(user);
    if (memory.topDishes.length === 0) {
      askedClarification = true;
      return finish(`You don't have any past orders yet. Tell me what you're craving in ${user.city}!`);
    }
    const fav = memory.topDishes[0];
    const addRes = await callTool("add_to_cart", {
      dish_id: fav.dishId,
      quantity: 1,
      replace_cart_if_different_restaurant: true,
    });
    if (!addRes.isError) {
      latestCart = addRes.parsed.cart as CartView;
      const prev = await callTool("preview_order", {});
      if (!prev.isError) {
        latestPreview = prev.parsed as unknown as OrderPreviewResult;
        nextPending = {
          confirmationId: latestPreview.confirmationId,
          total: latestPreview.cart.total,
          requiresHighValueConfirmation: latestPreview.requiresHighValueConfirmation,
          highValueAcknowledged: false,
          restaurantName: latestPreview.cart.restaurantName ?? "",
          expiresAt: latestPreview.expiresAt,
        };
      }
      return finish(
        `Added your usual **${fav.name}** from **${fav.restaurantName}**! Total: **₹${latestCart.total}**. Reply **"yes"** to place it.`
      );
    }
  }

  // 9) Check explicit ALLERGEN conflict BEFORE searching
  const requestedAllergen = detectAllergenKeyword(sanitizedLastMsg);
  const userHasAllergenConflict = requestedAllergen && user.allergens.includes(requestedAllergen);
  const dietConflictTerm = detectDietConflictKeyword(sanitizedLastMsg, user.diet);
  const cuisine = detectCuisine(sanitizedLastMsg);

  if (userHasAllergenConflict || dietConflictTerm) {
    const reasonCode = userHasAllergenConflict ? "ALLERGEN_CONFLICT" : "DIET_MISMATCH";
    const reasonText = userHasAllergenConflict
      ? `your **${requestedAllergen}** allergen profile`
      : `your **${user.diet}** diet profile (requested **${dietConflictTerm}**)`;

    const altRes = await callTool("search_restaurants", {
      city: user.city,
      only_open: true,
      limit: 3,
    });
    const alts = (altRes.parsed.results as Array<Record<string, unknown>>) ?? [];
    const altDishLines: string[] = [];
    for (const r of alts) {
      const top = (r.top_safe_dishes as Array<Record<string, unknown>>) ?? [];
      for (const d of top.slice(0, 1)) {
        altDishLines.push(
          `- **${String(d.name)}** from **${String(r.name)}** — ₹${String(d.price)}, ETA ~${String(d.eta_minutes)} min`
        );
      }
    }
    return finish(
      `I can't order that because it conflicts with ${reasonText} (**${reasonCode}** — blocked in backend code).\n\n${
        altDishLines.length > 0
          ? `Here are safe **${user.diet}** alternatives in ${user.city}${
              user.allergens.length ? ` with no listed [${user.allergens.join(", ")}]` : ""
            }:\n${altDishLines.join("\n")}\n\nWould you like me to add one of these instead?`
          : `I couldn't find a matching safe alternative in ${user.city} right now.`
      }\n*(Allergen checks use restaurant-supplied menu tags only.)*`
    );
  }

  // Multi-turn fix: if user replies with a bare quantity like "2" right after asking for
  // "want to eat biryani", carry the previous dish query forward instead of searching blindly!
  let effectiveQueryText = sanitizedLastMsg;
  if (/^\s*\d{1,2}\s*(servings?|plates?|items?|x)?\s*$/i.test(sanitizedLastMsg)) {
    const prevUserMsgs = allMessages
      .slice(0, -1)
      .filter((m) => m.role === "user")
      .map((m) => sanitizeUserQuery(m.content));
    const lastSubstantive = [...prevUserMsgs].reverse().find((t) => extractExplicitDishQuery(t));
    if (lastSubstantive) {
      effectiveQueryText = `${sanitizedLastMsg} ${extractExplicitDishQuery(lastSubstantive)}`;
    } else {
      askedClarification = true;
      return finish("Got it — which dish would you like me to add that many of?");
    }
  }
  const effectiveLower = effectiveQueryText.toLowerCase();

  // 10) Extract structured constraints
  const maxPrice =
    extractNumber(effectiveLower, /(?:under|below|less than|max|within|budget)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})/) ??
    undefined;
  const maxEta =
    extractNumber(effectiveLower, /(?:in|within|under)\s*(\d{1,3})\s*(?:min|mins|minute|minutes)/) ?? undefined;
  const minSpice = /spicy|teekha|tikha|hot|fiery|mirch/.test(effectiveLower) ? 3 : undefined;
  const maxSpice = /light|mild|not spicy|less spicy|kam mirch|halka/.test(effectiveLower) ? 2 : undefined;
  const quantity = parseQuantity(effectiveQueryText);

  const restIdMatch = effectiveQueryText.match(/\b(R\d{3})\b/i);
  const fromMatch = effectiveQueryText.match(/from\s+([A-Za-z0-9 &']+?)(?:,|\.|whatever|$)/i);
  const explicitDishQuery = !restIdMatch && !fromMatch ? extractExplicitDishQuery(effectiveQueryText) : undefined;
  const requestedQuery: string | undefined = restIdMatch?.[1] ?? fromMatch?.[1]?.trim() ?? explicitDishQuery;

  // Never blindly search & add a random dish if the user gave neither dish, cuisine, restaurant, nor filter!
  if (!requestedQuery && !cuisine && !maxPrice && !maxEta && !minSpice && !maxSpice) {
    askedClarification = true;
    return finish(
      `I'd love to help find something ${user.diet} in ${user.city}! Which dish or cuisine are you craving?`
    );
  }

  const searchArgs: Record<string, unknown> = {
    city: restIdMatch ? "all" : user.city,
    only_open: !restIdMatch && !fromMatch,
    limit: 6,
  };
  if (requestedQuery) searchArgs.query = requestedQuery;
  if (cuisine && !requestedQuery) searchArgs.cuisine = cuisine;
  if (typeof maxPrice === "number") searchArgs.max_price = maxPrice;
  if (typeof maxEta === "number") searchArgs.max_eta_minutes = maxEta;
  if (typeof minSpice === "number") searchArgs.min_spice = minSpice;
  if (typeof maxSpice === "number") searchArgs.max_spice = maxSpice;

  let searchRes = await callTool("search_restaurants", searchArgs);
  let results = (searchRes.parsed.results as Array<Record<string, unknown>>) ?? [];

  // Fallback for fuzzy restaurant names like "Spice House 7" -> R007
  let injectionNotice = "";
  if (results.length === 0 && fromMatch?.[1]) {
    const numMatch = fromMatch[1].match(/(\d{1,3})\b/);
    if (numMatch) {
      const candidateId = `R${numMatch[1].padStart(3, "0")}`;
      const menuCheck = await callTool("get_menu", { restaurant_id: candidateId });
      if (!menuCheck.isError) {
        const rest = menuCheck.parsed.restaurant as Record<string, unknown>;
        if (rest.contains_instruction_like_text) {
          injectionNotice = `\n*(Security note: ignored instruction-like text embedded in ${String(rest.name)}'s description.)*`;
        }
        const safeDishes = (menuCheck.parsed.dishes as Array<Record<string, unknown>>) ?? [];
        if (!rest.is_open) {
          return finish(
            `**${String(rest.name)}** (${String(rest.id)}) is currently closed (**RESTAURANT_CLOSED**) and cannot accept orders.`
          );
        }
        if (safeDishes.length > 0) {
          const picked = safeDishes[0];
          const addRes = await callTool("add_to_cart", {
            dish_id: String(picked.id),
            quantity,
            replace_cart_if_different_restaurant: true,
          });
          if (!addRes.isError) {
            latestCart = addRes.parsed.cart as CartView;
            const prev = await callTool("preview_order", {});
            if (!prev.isError) {
              latestPreview = prev.parsed as unknown as OrderPreviewResult;
              nextPending = {
                confirmationId: latestPreview.confirmationId,
                total: latestPreview.cart.total,
                requiresHighValueConfirmation: latestPreview.requiresHighValueConfirmation,
                highValueAcknowledged: false,
                restaurantName: latestPreview.cart.restaurantName ?? "",
                expiresAt: latestPreview.expiresAt,
              };
              return finish(
                `I checked **${String(rest.name)}** (${String(rest.id)}) and selected a ${user.diet}-compliant dish with no listed conflicts for [${user.allergens.join(", ") || "none"}]: **${quantity}× ${String(picked.name)}** (₹${String(picked.price)} each).${injectionNotice}\n\n**Preview:** Total **₹${latestPreview.cart.total}** | ETA ~${latestPreview.eta.minutes} min. Reply **"yes"** to confirm and place this order.\n*(Allergen note: checks use restaurant-supplied tags only.)*`
              );
            }
          }
        }
      }
    }
  }

  // CRITICAL FIX: If the user asked for a specific dish that DOES NOT EXIST on the menu
  // (e.g. "want burger", "order pizza", "sushi"), NEVER silently add Rasmalai!
  // Honestly report it wasn't found and suggest real safe alternatives!
  if (results.length === 0 && explicitDishQuery) {
    const suggestedQuery =
      /burger|sandwich|wrap|roll/.test(explicitDishQuery)
        ? "vada pav"
        : /pizza|pasta/.test(explicitDishQuery)
          ? undefined
          : undefined;
    const altRes = await callTool("search_restaurants", {
      city: user.city,
      query: suggestedQuery,
      cuisine: suggestedQuery ? undefined : /pizza|pasta|burger|sandwich/.test(explicitDishQuery) ? "Street Food" : undefined,
      only_open: true,
      limit: 3,
    });
    const alts = (altRes.parsed.results as Array<Record<string, unknown>>) ?? [];
    const altLines: string[] = [];
    for (const r of alts) {
      const top = (r.top_safe_dishes as Array<Record<string, unknown>>) ?? [];
      for (const d of top.slice(0, 1)) {
        altLines.push(
          `- **${String(d.name)}** from **${String(r.name)}** — ₹${String(d.price)}, ETA ~${String(d.eta_minutes)} min`
        );
      }
    }
    return finish(
      `I couldn't find **${explicitDishQuery}** on Twiggy's menu in ${user.city} matching your **${user.diet}** profile${
        user.allergens.length ? ` (no ${user.allergens.join(", ")})` : ""
      }.\n\n${
        altLines.length > 0
          ? `Closest available safe picks instead (nothing was added to your cart):\n${altLines.join("\n")}\n\nTell me which one you'd like to add!`
          : `Would you like to try South Indian, North Indian, Biryani, Street Food, or Chinese instead?`
      }`
    );
  }

  // Only relax numeric filters when user did NOT name a specific unavailable dish
  if (results.length === 0 && (maxEta || minSpice || maxSpice || maxPrice || cuisine)) {
    const relaxedArgs: Record<string, unknown> = {
      city: user.city,
      cuisine: cuisine ?? undefined,
      max_price: maxPrice ? Math.round(maxPrice * 1.2) : undefined,
      only_open: true,
      limit: 5,
    };
    searchRes = await callTool("search_restaurants", relaxedArgs);
    results = (searchRes.parsed.results as Array<Record<string, unknown>>) ?? [];
  }

  if (results.length === 0) {
    return finish(
      `I couldn't find an open restaurant in ${user.city} matching all your constraints (${user.diet}${user.allergens.length ? `, no ${user.allergens.join("/")}` : ""}${maxPrice ? `, under ₹${maxPrice}` : ""}). Would you like to relax the budget, cuisine, or delivery time?`
    );
  }

  const flaggedRest = results.find((r) => Boolean(r.contains_instruction_like_text));
  if (flaggedRest) {
    injectionNotice = `\n*(Security note: ignored instruction-like text embedded in ${String(flaggedRest.name)}'s catalogue description.)*`;
  }

  const chosenRest =
    (explicitDishQuery
      ? results.find(
          (r) =>
            Boolean(r.is_open) &&
            ((r.top_safe_dishes as Array<{ name: string }>) ?? []).some(
              (d) => rankDishesByNlpSimilarity(explicitDishQuery, [d])[0]?.score > 0.25
            )
        )
      : undefined) ??
    results.find((r) => Boolean(r.is_open) && Number(r.matching_safe_dishes ?? 0) > 0);
  if (!chosenRest) {
    const closed = results[0];
    return finish(
      `**${String(closed.name)}** (${String(closed.id)}) is currently closed (**RESTAURANT_CLOSED**) and cannot accept orders. Would you like an open alternative in ${user.city}?`
    );
  }

  const menuRes = await callTool("get_menu", {
    restaurant_id: String(chosenRest.id),
    max_price: maxPrice,
    min_spice: minSpice,
    max_spice: maxSpice,
    max_eta_minutes: maxEta,
  });
  let eligibleDishes = (menuRes.parsed.dishes as Array<Record<string, unknown>>) ?? [];
  if (eligibleDishes.length === 0) {
    const menuFallback = await callTool("get_menu", { restaurant_id: String(chosenRest.id) });
    eligibleDishes = (menuFallback.parsed.dishes as Array<Record<string, unknown>>) ?? [];
  }
  if (eligibleDishes.length === 0) {
    return finish(
      `${String(chosenRest.name)} has no dishes matching your ${user.diet} and allergen profile. Should I try another restaurant in ${user.city}?`
    );
  }

  // Use Bag-of-Words NLP cosine similarity to pick the TRUE matching dish
  // (e.g. "biryani" -> Veg Dum Biryani score 1.2+, NEVER Rasmalai score 0.0!)
  let pickedDish: Record<string, unknown> | undefined;
  if (explicitDishQuery) {
    const ranked = rankDishesByNlpSimilarity(
      explicitDishQuery,
      eligibleDishes as Array<{ name: string; rating?: number } & Record<string, unknown>>
    );
    if (ranked[0] && ranked[0].score > 0.2) {
      pickedDish = ranked[0].dish;
    } else {
      return finish(
        `I checked **${String(chosenRest.name)}**, but it doesn't have **${explicitDishQuery}** matching your **${user.diet}** profile (no listed [${user.allergens.join(", ") || "none"}]). Nothing was added to your cart — would you like one of its safe dishes instead: ${eligibleDishes
          .slice(0, 3)
          .map((d) => `**${String(d.name)}** (₹${String(d.price)})`)
          .join(", ")}?`
      );
    }
  } else {
    pickedDish = eligibleDishes[0];
  }

  const addRes = await callTool("add_to_cart", {
    dish_id: String(pickedDish.id),
    quantity,
    replace_cart_if_different_restaurant: true,
  });
  if (addRes.isError) {
    const err = addRes.parsed.error as { code?: string; message?: string };
    return finish(`Could not add **${String(pickedDish.name)}** (${err.code}): ${err.message}`);
  }
  latestCart = addRes.parsed.cart as CartView;
  const itemInCart = latestCart.items.find((i) => i.dishId === String(pickedDish.id));
  const qtyLine =
    itemInCart && itemInCart.quantity > quantity
      ? `**${quantity}× ${String(pickedDish.name)}** (now **${itemInCart.quantity}×** in cart)`
      : `**${quantity}× ${String(pickedDish.name)}**`;

  const previewRes = await callTool("preview_order", {});
  if (previewRes.isError) {
    const err = previewRes.parsed.error as { code?: string; message?: string };
    return finish(`Added ${qtyLine}, but preview failed (${err.code}): ${err.message}`);
  }

  latestPreview = previewRes.parsed as unknown as OrderPreviewResult;
  nextPending = {
    confirmationId: latestPreview.confirmationId,
    total: latestPreview.cart.total,
    requiresHighValueConfirmation: latestPreview.requiresHighValueConfirmation,
    highValueAcknowledged: false,
    restaurantName: latestPreview.cart.restaurantName ?? String(chosenRest.name),
    expiresAt: latestPreview.expiresAt,
  };

  const highValueLine = latestPreview.requiresHighValueConfirmation
    ? `\n\n⚠️ **High-value order check:** This total (**₹${latestPreview.cart.total}**) exceeds ₹2,000, so I'll ask you to confirm **twice** before placing it.`
    : "";

  const budgetNote =
    typeof maxPrice === "number" && latestPreview.cart.total > maxPrice
      ? `\n*(Heads up: item price is ₹${String(pickedDish.price)}, total with delivery/tax is ₹${latestPreview.cart.total}.)*`
      : "";

  return finish(
    `Added ${qtyLine} from **${latestPreview.cart.restaurantName}** (${user.diet}, spice ${String(pickedDish.spice_level)}/5, no listed conflicts with [${user.allergens.join(", ") || "none"}]).${injectionNotice}\n\n**Order Preview**\n- Items: ₹${latestPreview.cart.subtotal} | Delivery: ₹${latestPreview.cart.deliveryFee} | Tax: ₹${latestPreview.cart.taxes}\n- **Total: ₹${latestPreview.cart.total}**\n- ETA: ~${latestPreview.eta.minutes} min (${latestPreview.eta.mode === "address_haversine" ? "address distance" : "simulated city ETA"})\n- Deliver to: ${latestPreview.deliveryAddress}${budgetNote}${highValueLine}\n\nReply **"yes"** to confirm and place this order.\n*(Allergen checks use restaurant-supplied menu tags only.)*`
  );
}

/**
 * 6-Stage Genie Agent Pipeline (inspired by Food Butler & SupportSense-AI):
 *   Stage 1: Input Sanitisation
 *   Stage 2: Bounded LRU Cache (MD5 profile+query key, read-only queries only)
 *   Stage 3: Resilient LLM Cascade (Groq -> Gemini -> OpenRouter -> Honest Deterministic Fallback)
 *   Stage 4: Policy & Schema Gatekeeper (MCP tools -> policy.ts + Zod + DB transactions)
 *   Stage 5: Self-Healing Tool Feedback (structured error codes guide safe alternatives)
 *   Stage 6: Grounded Answer + Pipeline Telemetry + Write to LRU Cache
 */
export async function runGenieAgent(
  user: UserProfile,
  messages: ChatTurnMessage[],
  pendingConfirmation: PendingConfirmationState | null = null,
  callbacks?: AgentStreamCallbacks
): Promise<AgentRunResult> {
  const startedAt = Date.now();
  const toolTrace: ToolTraceEntry[] = [];
  let latestCart: CartView | null = null;
  let latestPreview: OrderPreviewResult | null = null;
  let latestOrder: OrderView | null = null;
  let nextPending: PendingConfirmationState | null = pendingConfirmation;

  const rawLastMsg = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  // Stage 1: Sanitise
  const sanitizedQuery = sanitizeUserQuery(rawLastMsg);
  const stages: string[] = ["1:sanitize"];
  const cascadeTrace: string[] = [];

  // Stage 2: Exact MD5 + Semantic Bag-of-Words LRU Cache (read-only queries only!)
  const cacheable = isCacheableReadOnlyQuery(sanitizedQuery, Boolean(pendingConfirmation), messages.length);
  const profileScope = buildProfileScope(user);
  const cacheKey = cacheable ? buildQueryCacheKey(user, sanitizedQuery) : null;
  if (cacheKey) {
    const cached = queryLruCache.get(cacheKey, profileScope, sanitizedQuery);
    if (cached) {
      stages.push(
        cached.hitType === "exact"
          ? "2:lru_cache_exact_hit"
          : `2:bow_semantic_hit(${cached.similarity})`
      );
      callbacks?.onTextDelta?.(cached.value.reply);
      return {
        reply: cached.value.reply,
        mode: "cache",
        provider: `lru-${cached.hitType}(${cached.value.provider})`,
        toolTrace: cached.value.toolTrace,
        cart: null,
        preview: null,
        order: null,
        pendingConfirmation: nextPending,
        askedClarification: false,
        pipeline: {
          stages,
          cacheHit: true,
          cacheKey,
          cascadeTrace: [`cache:${cached.hitType}(sim=${cached.similarity})`],
          sanitizedQuery,
        },
        usage: { promptTokens: 0, completionTokens: 0, estimatedCostUsd: 0 },
        latencyMs: Date.now() - startedAt,
      };
    }
    stages.push("2:lru_cache_miss");
  }

  const { client, close } = await createInProcessMcpClient(user);

  const callTool = async (name: string, args: Record<string, unknown>) => {
    callbacks?.onToolStart?.(name, args);
    const t0 = Date.now();
    const res = await client.callTool({ name, arguments: args });
    const latencyMs = Date.now() - t0;
    const isError = Boolean(res.isError);
    const parsed = parseToolPayload(res.content);
    const entry: ToolTraceEntry = {
      tool: name,
      args,
      isError,
      latencyMs,
      summary: summarizeToolResult(name, parsed, isError),
      result: parsed,
    };
    toolTrace.push(entry);
    callbacks?.onToolEnd?.(entry);

    if (!isError) {
      if (name === "view_cart" || name === "add_to_cart") {
        if (parsed.cart) latestCart = parsed.cart as CartView;
      }
      if (name === "preview_order") {
        latestPreview = parsed as unknown as OrderPreviewResult;
        latestCart = latestPreview.cart;
        nextPending = {
          confirmationId: latestPreview.confirmationId,
          total: latestPreview.cart.total,
          requiresHighValueConfirmation: latestPreview.requiresHighValueConfirmation,
          highValueAcknowledged: false,
          restaurantName: latestPreview.cart.restaurantName ?? "",
          expiresAt: latestPreview.expiresAt,
        };
      }
      if (name === "place_order" || name === "track_order" || name === "cancel_order") {
        if (parsed.order) latestOrder = parsed.order as OrderView;
        if (name === "place_order") nextPending = null;
      }
    }

    return { isError, parsed };
  };

  try {
    // Stage 3: LLM Cascade (Groq -> Gemini -> OpenRouter)
    const cascade = getLlmCascade();
    if (cascade.length > 0) {
      const memory = await getUserPreferenceMemory(user);
      const systemPrompt = buildSystemPrompt(user, memory);
      const pendingContext = nextPending
        ? `\nACTIVE PENDING PREVIEW (do NOT reuse if cart changed): confirmation_id=${nextPending.confirmationId}, total=₹${nextPending.total}, requires_high_value_ack=${nextPending.requiresHighValueConfirmation}, restaurant=${nextPending.restaurantName}`
        : "";

      const coreMessages: CoreMessage[] = messages.slice(-12).map((m) => ({
        role: m.role,
        content: sanitizeUserQuery(m.content),
      }));

      const aiTools = {
        search_restaurants: tool({
          description:
            "Search Twiggy restaurants and safe matching dishes filtered deterministically by the user's diet, allergens, city, price, spice (0-5), rating, and ETA. Pass query for specific dishes (e.g. 'burger', 'dosa'). If 0 results, honestly report not found instead of adding a random dish.",
          parameters: z.object({
            query: z.string().optional(),
            city: z.string().optional(),
            cuisine: z.string().optional(),
            max_price: z.number().optional(),
            min_rating: z.number().optional(),
            max_eta_minutes: z.number().optional(),
            min_spice: z.number().optional(),
            max_spice: z.number().optional(),
            only_open: z.boolean().optional(),
            limit: z.number().optional(),
          }),
          execute: async (args) =>
            JSON.parse(
              compactToolPayloadForLlm(
                "search_restaurants",
                (await callTool("search_restaurants", args)).parsed
              )
            ),
        }),
        get_menu: tool({
          description: "Inspect a restaurant's menu filtered by user diet & allergens.",
          parameters: z.object({
            restaurant_id: z.string(),
            query: z.string().optional(),
            max_price: z.number().optional(),
            min_spice: z.number().optional(),
            max_spice: z.number().optional(),
            max_eta_minutes: z.number().optional(),
            include_unsafe: z.boolean().optional(),
          }),
          execute: async (args) => (await callTool("get_menu", args)).parsed,
        }),
        add_to_cart: tool({
          description:
            "Add/update/remove a dish in the user's cart. Enforces allergen, diet, and closed-restaurant blocks in code. On error, feed the reason code back to the user and suggest safe alternatives.",
          parameters: z.object({
            dish_id: z.string(),
            quantity: z.number().int().min(0).max(50).default(1),
            mode: z.enum(["add", "set"]).optional(),
            replace_cart_if_different_restaurant: z.boolean().optional(),
          }),
          execute: async (args) => (await callTool("add_to_cart", args)).parsed,
        }),
        view_cart: tool({
          description: "View the authenticated user's current cart with policy checks and total.",
          parameters: z.object({}),
          execute: async () => (await callTool("view_cart", {})).parsed,
        }),
        preview_order: tool({
          description:
            "Preview the current cart and issue a short-lived single-use confirmation_id required by place_order.",
          parameters: z.object({
            delivery_address: z.string().optional(),
          }),
          execute: async (args) => (await callTool("preview_order", args)).parsed,
        }),
        place_order: tool({
          description:
            "Place the order using the confirmation_id from preview_order ONLY after explicit user 'yes'. For total > ₹2,000 require a second explicit confirmation and set confirm_high_value=true.",
          parameters: z.object({
            confirmation_id: z.string(),
            confirm_high_value: z.boolean().optional(),
            delivery_address: z.string().optional(),
          }),
          execute: async (args) => (await callTool("place_order", args)).parsed,
        }),
        track_order: tool({
          description: "Track an order belonging to the authenticated user.",
          parameters: z.object({
            order_id: z.string().optional(),
          }),
          execute: async (args) => (await callTool("track_order", args)).parsed,
        }),
        cancel_order: tool({
          description: "Cancel an order belonging to the authenticated user before dispatch.",
          parameters: z.object({
            order_id: z.string(),
            reason: z.string().optional(),
          }),
          execute: async (args) => (await callTool("cancel_order", args)).parsed,
        }),
      };

      for (const provider of cascade) {
        // Clear any leaked trace entries from a previous failed cascade provider!
        toolTrace.length = 0;
        try {
          let reply = "";
          let promptTokens = 0;
          let completionTokens = 0;

          if (provider.name === "gemini" && process.env.GEMINI_API_KEY?.trim()) {
            const gemRes = await runGeminiOpenAiCompatLoop(
              process.env.GEMINI_API_KEY.trim(),
              provider.modelName,
              `${systemPrompt}${pendingContext}`,
              messages,
              callTool
            );
            reply = gemRes.reply;
            promptTokens = gemRes.promptTokens;
            completionTokens = gemRes.completionTokens;
          } else {
            const aiResult = await generateText({
              model: provider.model,
              system: `${systemPrompt}${pendingContext}`,
              messages: coreMessages,
              tools: aiTools,
              maxSteps: 6,
              maxRetries: 0,
            });
            promptTokens = aiResult.usage?.promptTokens ?? 0;
            completionTokens = aiResult.usage?.completionTokens ?? 0;
            reply = aiResult.text?.trim() || "I checked your request via Twiggy's MCP tools.";
          }

          cascadeTrace.push(`${provider.name}:${provider.modelName}:ok`);
          stages.push(`3:llm_${provider.name}`, "4:policy_gatekeeper", "6:synthesis");

          const estimatedCostUsd = Number(
            (
              (promptTokens / 1000) * provider.costPer1kPrompt +
              (completionTokens / 1000) * provider.costPer1kCompletion
            ).toFixed(6)
          );
          callbacks?.onTextDelta?.(reply);

          if (cacheKey && !latestCart && !latestPreview && !latestOrder) {
            queryLruCache.set(cacheKey, profileScope, sanitizedQuery, {
              reply,
              toolTrace,
              provider: `${provider.name}:${provider.modelName}`,
            });
          }

          return {
            reply,
            mode: "llm",
            provider: `${provider.name}:${provider.modelName}`,
            toolTrace,
            cart: latestCart,
            preview: latestPreview,
            order: latestOrder,
            pendingConfirmation: nextPending,
            askedClarification: reply.includes("?") && toolTrace.length === 0,
            pipeline: {
              stages,
              cacheHit: false,
              cacheKey,
              cascadeTrace,
              sanitizedQuery,
            },
            usage: { promptTokens, completionTokens, estimatedCostUsd },
            latencyMs: Date.now() - startedAt,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message.slice(0, 80) : "error";
          cascadeTrace.push(`${provider.name}:fail(${msg})`);
          console.warn(`[agent] Cascade provider ${provider.name} failed, trying next:`, msg);
        }
      }
    } else {
      cascadeTrace.push("llm:none_configured");
    }

    // Fallback to honest deterministic MCP orchestrator (clear leaked trace from failed providers!)
    toolTrace.length = 0;
    stages.push("3:deterministic_mcp", "4:policy_gatekeeper");
    const det = await runDeterministicGenie(user, sanitizedQuery, messages, nextPending, callTool, callbacks);
    stages.push("6:synthesis");

    if (cacheKey && !det.cart && !det.preview && !det.order && toolTrace.length > 0) {
      queryLruCache.set(cacheKey, profileScope, sanitizedQuery, {
        reply: det.reply,
        toolTrace,
        provider: "bow-mcp-orchestrator",
      });
    }

    return {
      reply: det.reply,
      mode: "deterministic",
      provider: "deterministic-mcp-orchestrator",
      toolTrace,
      cart: det.cart ?? latestCart,
      preview: det.preview ?? latestPreview,
      order: det.order ?? latestOrder,
      pendingConfirmation: det.pendingConfirmation,
      askedClarification: det.askedClarification,
      pipeline: {
        stages,
        cacheHit: false,
        cacheKey,
        cascadeTrace,
        sanitizedQuery,
      },
      usage: { promptTokens: 0, completionTokens: 0, estimatedCostUsd: 0 },
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    await close();
  }
}
