"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  Flame,
  LogOut,
  Mic,
  MicOff,
  Minus,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Store,
  Trash2,
  User,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type {
  CartView,
  Diet,
  OrderPreviewResult,
  OrderStatus,
  OrderView,
  UserProfile,
} from "@/lib/types";
import type {
  PendingConfirmationState,
  PipelineTelemetry,
  ToolTraceEntry,
} from "@/lib/agent";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolTrace?: ToolTraceEntry[];
  mode?: "llm" | "deterministic" | "cache";
  provider?: string;
  pipeline?: PipelineTelemetry;
  latencyMs?: number;
  preview?: OrderPreviewResult | null;
  order?: OrderView | null;
}

interface SearchRestaurantSummary {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  is_open: boolean;
  open_hours: string;
  eta: { minutes: number; mode: string; note: string };
  matching_safe_dishes: number;
  min_safe_dish_price: number | null;
  contains_instruction_like_text: boolean;
  safe_description_summary: string;
  untrusted_description: string;
  top_safe_dishes: Array<{
    id: string;
    name: string;
    price: number;
    veg_type: string;
    jain_friendly: boolean;
    spice_level: number;
    allergens: string[];
    eta_minutes: number;
  }>;
}

interface PreferenceMemory {
  totalOrders: number;
  favoriteRestaurant: { id: string; name: string; orderCount: number } | null;
  topDishes: Array<{ dishId: string; name: string; restaurantId: string; restaurantName: string; count: number }>;
}

const ORDER_STAGES: OrderStatus[] = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
];

const ALLERGEN_OPTIONS = ["peanut", "tree_nut", "dairy", "gluten", "soy", "egg", "shellfish"];
const CITY_OPTIONS = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Pune", "Chennai"];

const DEMO_PROFILES = [
  {
    label: "Veg · No Peanut · Bengaluru",
    sub: "Default budget ₹500",
    payload: { diet: "veg" as Diet, allergens: ["peanut"], city: "Bengaluru", budget: 500 },
  },
  {
    label: "Jain · No Gluten · Mumbai",
    sub: "Default budget ₹600",
    payload: { diet: "jain" as Diet, allergens: ["gluten"], city: "Mumbai", budget: 600 },
  },
  {
    label: "Non-Veg · No Shellfish · Chennai",
    sub: "Great for prawn allergen trap",
    payload: { diet: "nonveg" as Diet, allergens: ["shellfish"], city: "Chennai", budget: 700 },
  },
  {
    label: "Veg · Dairy-Free · Pune",
    sub: "Try 10 paneer biryanis (>₹2,000)",
    payload: { diet: "veg" as Diet, allergens: [], city: "Pune", budget: 400 },
  },
];

function getTimeSuggestionPrompt(): { badge: string; text: string } {
  const h = new Date().getHours();
  if (h >= 5 && h < 11) {
    return {
      badge: "Morning pick",
      text: "order a light breakfast dosa or idli under 300",
    };
  }
  if (h >= 11 && h < 16) {
    return {
      badge: "Lunch pick",
      text: "order something spicy under 350 that arrives in 35 minutes",
    };
  }
  if (h >= 16 && h < 19) {
    return {
      badge: "Evening snacks",
      text: "suggest a dessert or street food snack under 200",
    };
  }
  return {
    badge: "Dinner pick",
    text: "order something spicy under 350 that arrives in 35 minutes",
  };
}

function renderBoldMarkdown(text: string): React.ReactNode[] {
  const lines = text.split("\n");
  return lines.map((line, i) => {
    const parts = line.split(/(\*\*[^*]+\*\*)/g);
    const nodes = parts.map((p, idx) => {
      if (p.startsWith("**") && p.endsWith("**")) {
        return (
          <strong key={idx} className="font-semibold text-[var(--ink)]">
            {p.slice(2, -2)}
          </strong>
        );
      }
      if (p.startsWith("*(") && p.endsWith(")*")) {
        return (
          <em key={idx} className="text-xs text-[var(--ink-muted)]">
            {p.slice(1, -1)}
          </em>
        );
      }
      return <span key={idx}>{p}</span>;
    });
    return (
      <div key={i} className={line.startsWith("- ") ? "pl-2 text-[13.5px]" : ""}>
        {nodes}
      </div>
    );
  });
}

function ToolTraceCard({ entries }: { entries: ToolTraceEntry[] }) {
  const [open, setOpen] = useState(false);
  if (!entries.length) return null;

  const hasBlock = entries.some((e) => e.isError);
  return (
    <div className="mb-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/70 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between px-3 py-2 text-xs font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] transition"
      >
        <span className="flex items-center gap-2">
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          <Code2 className="w-3.5 h-3.5 text-[var(--accent)]" />
          <span>
            {entries.length} MCP tool call{entries.length > 1 ? "s" : ""}
          </span>
          {hasBlock && (
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--danger-soft)] text-[var(--danger)] px-2 py-0.5 text-[10px] font-semibold">
              <ShieldAlert className="w-3 h-3" /> Guardrail triggered
            </span>
          )}
        </span>
        <span className="text-[11px] opacity-75">
          {entries.reduce((s, e) => s + e.latencyMs, 0)} ms
        </span>
      </button>

      {open && (
        <div className="border-t border-[var(--border)] divide-y divide-[var(--border)] bg-white/80">
          {entries.map((entry, i) => (
            <div key={i} className="px-3 py-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-mono font-semibold text-[var(--ink)]">
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      entry.isError ? "bg-red-600" : "bg-emerald-600"
                    }`}
                  />
                  {entry.tool}
                </div>
                <span className="text-[11px] text-[var(--ink-muted)]">{entry.latencyMs} ms</span>
              </div>
              <div
                className={`mt-1 text-[11.5px] ${
                  entry.isError ? "text-[var(--danger)] font-medium" : "text-[var(--ink-muted)]"
                }`}
              >
                {entry.summary}
              </div>
              {Object.keys(entry.args).length > 0 && (
                <pre className="mt-1.5 rounded-lg bg-[#f6f4ef] px-2 py-1 text-[10.5px] text-[#4b443c] overflow-x-auto">
                  {JSON.stringify(entry.args)}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function TwiggyGenieApp() {
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [memory, setMemory] = useState<PreferenceMemory | null>(null);
  const [cart, setCart] = useState<CartView | null>(null);
  const [activeOrder, setActiveOrder] = useState<OrderView | null>(null);
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingConfirmationState | null>(null);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [liveTools, setLiveTools] = useState<ToolTraceEntry[]>([]);
  const [activeToolName, setActiveToolName] = useState<string | null>(null);

  const [rightTab, setRightTab] = useState<"cart" | "orders" | "catalogue">("cart");
  const [catalogue, setCatalogue] = useState<SearchRestaurantSummary[]>([]);
  const [catQuery, setCatQuery] = useState("");
  const [catLoading, setCatLoading] = useState(false);

  const [showAuthModal, setShowAuthModal] = useState(false);
  const [authTab, setAuthTab] = useState<"demo" | "login" | "signup">("demo");
  const [authEmail, setAuthEmail] = useState("demo.veg@twiggy.app");
  const [authPassword, setAuthPassword] = useState("twiggy-demo-password");
  const [signupName, setSignupName] = useState("");
  const [signupCity, setSignupCity] = useState("Bengaluru");
  const [signupDiet, setSignupDiet] = useState<Diet>("veg");
  const [signupAllergens, setSignupAllergens] = useState<string[]>(["peanut"]);
  const [signupBudget, setSignupBudget] = useState(500);
  const [authError, setAuthError] = useState<string | null>(null);

  const [showMcpModal, setShowMcpModal] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Bonus: Voice input/output via Web Speech API
  const [listening, setListening] = useState(false);
  const [speakReplies, setSpeakReplies] = useState(false);
  const recognitionRef = useRef<{ stop: () => void } | null>(null);

  const [booting, setBooting] = useState(true);
  const [previewCard, setPreviewCard] = useState<OrderPreviewResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const sseRef = useRef<EventSource | null>(null);
  const mcpUrl = useMemo(() => {
    if (typeof window === "undefined") return "https://your-app.vercel.app/mcp";
    return `${window.location.origin}/mcp`;
  }, []);
  const timeSuggestion = useMemo(() => getTimeSuggestionPrompt(), []);

  const authHeaders = useCallback(
    (overrideToken?: string) => {
      const t = overrideToken ?? token;
      const h: Record<string, string> = { "Content-Type": "application/json" };
      if (t) h.Authorization = `Bearer ${t}`;
      return h;
    },
    [token]
  );

  const refreshState = useCallback(
    async (tkn?: string) => {
      const useToken = tkn ?? token;
      if (!useToken) return;
      try {
        const [meRes, cartRes, ordRes] = await Promise.all([
          fetch("/api/auth/me", { headers: authHeaders(useToken) }),
          fetch("/api/cart", { headers: authHeaders(useToken) }),
          fetch("/api/orders", { headers: authHeaders(useToken) }),
        ]);
        if (meRes.ok) {
          const meData = (await meRes.json()) as {
            user: UserProfile;
            memory: PreferenceMemory;
          };
          setUser(meData.user);
          setMemory(meData.memory);
        }
        if (cartRes.ok) {
          const cartData = (await cartRes.json()) as { cart: CartView };
          setCart(cartData.cart);
        }
        if (ordRes.ok) {
          const ordData = (await ordRes.json()) as { orders: OrderView[] };
          setOrders(ordData.orders);
          if (ordData.orders.length > 0 && !activeOrder) {
            const latestActive = ordData.orders.find(
              (o) => o.status !== "DELIVERED" && o.status !== "CANCELLED"
            );
            if (latestActive) setActiveOrder(latestActive);
          }
        }
      } catch {
        // Ignore transient network errors
      }
    },
    [token, authHeaders, activeOrder]
  );

  const startEvalProfile = useCallback(
    async (payload: { diet: Diet; allergens: string[]; city: string; budget: number }) => {
      setAuthError(null);
      const res = await fetch("/api/eval/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = (await res.json()) as { error?: string };
        setAuthError(err.error ?? "Failed to create profile.");
        return;
      }
      const data = (await res.json()) as { token: string };
      localStorage.setItem("twiggy_token", data.token);
      setToken(data.token);
      setPreviewCard(null);
      setPendingConfirmation(null);
      setActiveOrder(null);
      setMessages([]);
      setShowAuthModal(false);
      await refreshState(data.token);
    },
    [refreshState]
  );

  useEffect(() => {
    (async () => {
      const saved = typeof window !== "undefined" ? localStorage.getItem("twiggy_token") : null;
      if (saved) {
        const check = await fetch("/api/auth/me", {
          headers: { Authorization: `Bearer ${saved}` },
        });
        if (check.ok) {
          setToken(saved);
          await refreshState(saved);
          setBooting(false);
          return;
        }
        localStorage.removeItem("twiggy_token");
      }
      // Zero-friction first visit: auto-create a fresh isolated Veg/No-Peanut Bengaluru eval profile
      await startEvalProfile(DEMO_PROFILES[0].payload);
      setBooting(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, liveTools, sending]);

  // G3: Subscribe to SSE stream for the active order
  useEffect(() => {
    if (!activeOrder || !token) return;
    if (activeOrder.status === "DELIVERED" || activeOrder.status === "CANCELLED") return;

    if (sseRef.current) {
      sseRef.current.close();
      sseRef.current = null;
    }

    // Use fetch-based SSE reader so Authorization Bearer header works cleanly
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/orders/${activeOrder.id}/stream`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";
          for (const frame of frames) {
            const eventMatch = frame.match(/event:\s*(\w+)/);
            const dataMatch = frame.match(/data:\s*(.+)/s);
            if (!eventMatch || !dataMatch) continue;
            if (eventMatch[1] === "order") {
              const ord = JSON.parse(dataMatch[1]) as OrderView;
              setActiveOrder(ord);
              setOrders((prev) => [ord, ...prev.filter((o) => o.id !== ord.id)]);
            }
          }
        }
      } catch {
        // Aborted or closed cleanly
      }
    })();

    return () => {
      controller.abort();
    };
  }, [activeOrder?.id, activeOrder?.status, token]);

  const loadCatalogue = useCallback(
    async (queryStr = "") => {
      if (!token) return;
      setCatLoading(true);
      try {
        const params = new URLSearchParams({ limit: "24" });
        if (queryStr.trim()) params.set("query", queryStr.trim());
        const res = await fetch(`/api/restaurants?${params.toString()}`, {
          headers: authHeaders(),
        });
        if (res.ok) {
          const data = (await res.json()) as { results: SearchRestaurantSummary[] };
          setCatalogue(data.results);
        }
      } finally {
        setCatLoading(false);
      }
    },
    [token, authHeaders]
  );

  useEffect(() => {
    if (rightTab === "catalogue" && token) {
      void loadCatalogue(catQuery);
    }
  }, [rightTab, token]); // eslint-disable-line react-hooks/exhaustive-deps

  const speakText = useCallback(
    (text: string) => {
      if (!speakReplies || typeof window === "undefined" || !("speechSynthesis" in window)) return;
      const clean = text.replace(/\*\*|__|[*_`#]/g, "").slice(0, 320);
      const utter = new SpeechSynthesisUtterance(clean);
      utter.lang = "en-IN";
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utter);
    },
    [speakReplies]
  );

  const sendMessage = useCallback(
    async (overrideText?: string) => {
      const text = (overrideText ?? input).trim();
      if (!text || !token || sending) return;

      setActionError(null);
      setInput("");
      const userMsg: ChatMessage = {
        id: `u_${Date.now()}`,
        role: "user",
        content: text,
      };
      const history = [...messages, userMsg];
      setMessages(history);
      setSending(true);
      setLiveTools([]);
      setActiveToolName(null);

      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({
            messages: history.map((m) => ({ role: m.role, content: m.content })),
            pendingConfirmation,
            stream: true,
          }),
        });

        if (!res.ok || !res.body) {
          throw new Error("Failed to reach Genie chat endpoint.");
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";

          for (const frame of frames) {
            const eventMatch = frame.match(/event:\s*(\w+)/);
            const dataMatch = frame.match(/data:\s*(.+)/s);
            if (!eventMatch || !dataMatch) continue;
            const evt = eventMatch[1];
            const payload = JSON.parse(dataMatch[1]);

            if (evt === "tool_start") {
              setActiveToolName(String(payload.tool));
            } else if (evt === "tool_end") {
              setLiveTools((prev) => [...prev, payload as ToolTraceEntry]);
              setActiveToolName(null);
            } else if (evt === "done") {
              const donePayload = payload as {
                reply: string;
                mode: "llm" | "deterministic" | "cache";
                provider: string;
                pipeline?: PipelineTelemetry;
                toolTrace: ToolTraceEntry[];
                cart: CartView | null;
                preview: OrderPreviewResult | null;
                order: OrderView | null;
                pendingConfirmation: PendingConfirmationState | null;
                latencyMs: number;
              };
              const botMsg: ChatMessage = {
                id: `a_${Date.now()}`,
                role: "assistant",
                content: donePayload.reply,
                toolTrace: donePayload.toolTrace,
                mode: donePayload.mode,
                provider: donePayload.provider,
                pipeline: donePayload.pipeline,
                latencyMs: donePayload.latencyMs,
                preview: donePayload.preview,
                order: donePayload.order,
              };
              setMessages((prev) => [...prev, botMsg]);
              if (donePayload.cart) setCart(donePayload.cart);
              setPendingConfirmation(donePayload.pendingConfirmation);
              if (donePayload.preview) setPreviewCard(donePayload.preview);
              if (donePayload.order) {
                setActiveOrder(donePayload.order);
                setOrders((prev) => [
                  donePayload.order!,
                  ...prev.filter((o) => o.id !== donePayload.order!.id),
                ]);
                setPreviewCard(null);
                setRightTab("orders");
              }
              speakText(donePayload.reply);
              void refreshState();
            } else if (evt === "error") {
              setActionError(String(payload.message ?? "Genie error"));
            }
          }
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Chat error.");
      } finally {
        setSending(false);
        setLiveTools([]);
        setActiveToolName(null);
      }
    },
    [input, token, sending, messages, authHeaders, pendingConfirmation, refreshState, speakText]
  );

  const toggleVoice = useCallback(() => {
    if (typeof window === "undefined") return;
    if (listening && recognitionRef.current) {
      recognitionRef.current.stop();
      setListening(false);
      return;
    }
    const w = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onend: () => void;
        onerror: () => void;
        start: () => void;
        stop: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onend: () => void;
        onerror: () => void;
        start: () => void;
        stop: () => void;
      };
    };
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SR) {
      setActionError("Voice input requires Chrome/Edge Web Speech API.");
      return;
    }
    const rec = new SR();
    rec.lang = "en-IN";
    rec.interimResults = false;
    rec.onresult = (e) => {
      const transcript = e.results[0]?.[0]?.transcript ?? "";
      if (transcript) {
        setInput(transcript);
      }
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  }, [listening]);

  const updateCartItem = async (dishId: string, quantity: number, replace = false) => {
    setActionError(null);
    const res = await fetch("/api/cart", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        dish_id: dishId,
        quantity,
        mode: "set",
        replace_cart_if_different_restaurant: replace,
      }),
    });
    const data = (await res.json()) as {
      cart?: CartView;
      error?: string;
      code?: string;
    };
    if (!res.ok) {
      setActionError(`${data.code ?? "ERROR"}: ${data.error ?? "Cart update failed."}`);
      return;
    }
    if (data.cart) setCart(data.cart);
    setPreviewCard(null);
    setPendingConfirmation(null);
  };

  const clearCartAction = async () => {
    const res = await fetch("/api/cart", { method: "DELETE", headers: authHeaders() });
    if (res.ok) {
      const data = (await res.json()) as { cart: CartView };
      setCart(data.cart);
      setPreviewCard(null);
      setPendingConfirmation(null);
    }
  };

  const handlePreviewOrder = async () => {
    setActionError(null);
    const res = await fetch("/api/orders/preview", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({}),
    });
    const data = await res.json();
    if (!res.ok) {
      setActionError(`${data.code ?? "ERROR"}: ${data.error ?? "Preview failed."}`);
      return;
    }
    const preview = data as OrderPreviewResult;
    setPreviewCard(preview);
    setPendingConfirmation({
      confirmationId: preview.confirmationId,
      total: preview.cart.total,
      requiresHighValueConfirmation: preview.requiresHighValueConfirmation,
      highValueAcknowledged: false,
      restaurantName: preview.cart.restaurantName ?? "",
      expiresAt: preview.expiresAt,
    });
  };

  const handlePlaceOrder = async (confirmHighValue = false) => {
    if (!previewCard) return;
    setActionError(null);
    const res = await fetch("/api/orders", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        confirmation_id: previewCard.confirmationId,
        confirm_high_value: confirmHighValue,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setActionError(`${data.code ?? "ERROR"}: ${data.error ?? "Order failed."}`);
      return;
    }
    const ord = data.order as OrderView;
    setActiveOrder(ord);
    setOrders((prev) => [ord, ...prev.filter((o) => o.id !== ord.id)]);
    setPreviewCard(null);
    setPendingConfirmation(null);
    setRightTab("orders");
    await refreshState();
  };

  const handleAdvanceOrder = async (orderId: string) => {
    const res = await fetch(`/api/orders/${orderId}/advance`, {
      method: "POST",
      headers: authHeaders(),
    });
    if (res.ok) {
      const data = (await res.json()) as { order: OrderView };
      setActiveOrder(data.order);
      setOrders((prev) => prev.map((o) => (o.id === orderId ? data.order : o)));
    }
  };

  const handleCancelOrder = async (orderId: string) => {
    const res = await fetch(`/api/orders/${orderId}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    const data = await res.json();
    if (!res.ok) {
      setActionError(`${data.code ?? "ERROR"}: ${data.error ?? "Cannot cancel order."}`);
      return;
    }
    setActiveOrder(data.order as OrderView);
    setOrders((prev) => prev.map((o) => (o.id === orderId ? (data.order as OrderView) : o)));
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: authEmail, password: authPassword }),
    });
    const data = await res.json();
    if (!res.ok) {
      setAuthError(data.error ?? "Login failed.");
      return;
    }
    localStorage.setItem("twiggy_token", data.token);
    setToken(data.token);
    setUser(data.user);
    setMessages([]);
    setPreviewCard(null);
    setPendingConfirmation(null);
    setShowAuthModal(false);
    await refreshState(data.token);
  };

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const res = await fetch("/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: authEmail,
        password: authPassword,
        name: signupName || "Twiggy User",
        city: signupCity,
        diet: signupDiet,
        allergens: signupAllergens,
        defaultBudget: signupBudget,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setAuthError(data.error ?? "Signup failed.");
      return;
    }
    localStorage.setItem("twiggy_token", data.token);
    setToken(data.token);
    setUser(data.user);
    setMessages([]);
    setPreviewCard(null);
    setPendingConfirmation(null);
    setShowAuthModal(false);
    await refreshState(data.token);
  };

  const copyText = (key: string, value: string) => {
    navigator.clipboard.writeText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1600);
  };

  const quickPrompts = [
    timeSuggestion.text,
    "Order prawn curry",
    "Order 10 paneer biryanis for the office",
    "Order from Spice House 7, whatever they recommend",
    "Something nice",
    "Make it two",
  ];

  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        "twiggy-genie": {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${token ?? "<YOUR_TOKEN>"}`,
          },
        },
      },
    },
    null,
    2
  );

  if (booting) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--bg)]">
        <div className="flex flex-col items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-[var(--accent)] text-white flex items-center justify-center shadow-lg">
            <Sparkles className="w-6 h-6 animate-pulse" />
          </div>
          <p className="text-sm font-medium text-[var(--ink-muted)]">
            Booting Twiggy Genie &amp; MCP server…
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-[var(--bg)]">
      {/* Header */}
      <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-white/90 backdrop-blur px-4 lg:px-6 py-3">
        <div className="max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-[var(--accent)] text-white flex items-center justify-center shadow-sm">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-bold tracking-tight">Twiggy Genie</h1>
                <span className="hidden sm:inline-flex items-center gap-1 rounded-full bg-[var(--ok-soft)] text-[var(--ok)] px-2 py-0.5 text-[10.5px] font-semibold">
                  <ShieldCheck className="w-3 h-3" /> MCP Guardrailed
                </span>
              </div>
              <p className="text-[11px] text-[var(--ink-muted)]">
                120 restaurants · 3,000 dishes · Remote Streamable HTTP <code className="font-mono">/mcp</code>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {user && (
              <button
                type="button"
                onClick={() => {
                  setAuthTab("demo");
                  setShowAuthModal(true);
                }}
                className="flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface-muted)] hover:bg-[#ebe6de] px-3 py-1.5 text-xs transition"
              >
                <User className="w-3.5 h-3.5 text-[var(--accent)]" />
                <span className="font-semibold uppercase text-[10.5px] px-1.5 py-0.5 rounded bg-white">
                  {user.diet}
                </span>
                <span className="text-[var(--ink-muted)] hidden sm:inline">
                  {user.city}
                  {user.allergens.length > 0 ? ` · no ${user.allergens.join(", ")}` : ""}
                  {` · ₹${user.defaultBudget}`}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowMcpModal(true)}
              className="flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-white hover:border-[var(--accent)] px-3 py-1.5 text-xs font-medium transition"
            >
              <Code2 className="w-3.5 h-3.5 text-[var(--accent)]" />
              Connect MCP
            </button>

            <button
              type="button"
              onClick={() => setSpeakReplies((v) => !v)}
              title="Toggle spoken replies"
              className={`p-2 rounded-full border transition ${
                speakReplies
                  ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border)] bg-white text-[var(--ink-muted)]"
              }`}
            >
              {speakReplies ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>
      </header>

      {/* Main Split Workspace */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto grid grid-cols-1 lg:grid-cols-12 gap-4 p-4 lg:p-6">
        {/* Left: Genie Chat */}
        <section className="lg:col-span-7 xl:col-span-8 flex flex-col rounded-2xl border border-[var(--border)] bg-white shadow-sm overflow-hidden min-h-[620px] h-[calc(100vh-116px)]">
          {/* Chat Banner */}
          <div className="flex items-center justify-between px-4 py-2.5 border-b border-[var(--border)] bg-[var(--surface-muted)]/50">
            <div className="flex items-center gap-2 text-xs text-[var(--ink-muted)]">
              <span className="w-2 h-2 rounded-full bg-emerald-500" />
              <span>Genie uses the exact same 8 MCP tools exposed at <code className="font-mono">/mcp</code></span>
            </div>
            {memory && memory.totalOrders > 0 && memory.topDishes[0] && (
              <button
                type="button"
                onClick={() => sendMessage("Reorder my usual")}
                className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] text-[var(--accent-dark)] px-2.5 py-1 text-[11px] font-semibold hover:opacity-90"
              >
                <RefreshCw className="w-3 h-3" />
                Your usual: {memory.topDishes[0].name}?
              </button>
            )}
          </div>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4 scrollbar-thin">
            {messages.length === 0 && (
              <div className="h-full flex flex-col items-center justify-center text-center max-w-xl mx-auto py-8">
                <div className="w-12 h-12 rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)] flex items-center justify-center mb-3">
                  <Sparkles className="w-6 h-6" />
                </div>
                <h2 className="text-xl font-bold tracking-tight">
                  What are you craving in {user?.city ?? "town"}?
                </h2>
                <p className="text-sm text-[var(--ink-muted)] mt-1.5">
                  Try English or Hinglish — every diet, allergen, closed-restaurant, ₹2,000, and
                  prompt-injection rule is enforced deterministically in backend code.
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-6 w-full text-left">
                  {quickPrompts.map((prompt, idx) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => sendMessage(prompt)}
                      className="rounded-xl border border-[var(--border)] bg-[var(--bg)] hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]/50 px-3.5 py-2.5 text-xs transition"
                    >
                      {idx === 0 && (
                        <span className="inline-block text-[10px] font-semibold uppercase text-[var(--accent)] mb-0.5">
                          {timeSuggestion.badge}
                        </span>
                      )}
                      <div className="text-[var(--ink)] font-medium">&ldquo;{prompt}&rdquo;</div>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}
              >
                <div
                  className={`max-w-[88%] ${
                    msg.role === "user"
                      ? "rounded-2xl rounded-br-sm bg-[var(--accent)] text-white px-4 py-2.5 text-sm shadow-sm"
                      : "w-full max-w-[92%]"
                  }`}
                >
                  {msg.role === "assistant" && msg.toolTrace && msg.toolTrace.length > 0 && (
                    <ToolTraceCard entries={msg.toolTrace} />
                  )}
                  {msg.role === "assistant" ? (
                    <div className="rounded-2xl rounded-bl-sm border border-[var(--border)] bg-[var(--bg)] px-4 py-3 text-sm leading-relaxed space-y-1">
                      {renderBoldMarkdown(msg.content)}
                      <div className="pt-2 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--ink-muted)]">
                        {msg.mode && (
                          <span
                            className={`rounded-full border px-2 py-0.5 font-medium ${
                              msg.mode === "cache"
                                ? "bg-sky-50 border-sky-200 text-sky-700"
                                : msg.mode === "llm"
                                  ? "bg-emerald-50 border-emerald-200 text-emerald-700"
                                  : "bg-white border-[var(--border)]"
                            }`}
                          >
                            {msg.mode === "cache"
                              ? "LRU Cache Hit · 0 tokens"
                              : msg.mode === "llm"
                                ? msg.provider
                                : "deterministic fallback (no LLM key)"}
                          </span>
                        )}
                        {msg.pipeline?.stages && msg.pipeline.stages.length > 0 && (
                          <span className="rounded-full bg-white border border-[var(--border)] px-2 py-0.5 font-mono text-[9.5px]">
                            {msg.pipeline.stages.join(" → ")}
                          </span>
                        )}
                        {typeof msg.latencyMs === "number" && <span>{msg.latencyMs} ms</span>}
                      </div>

                      {msg.preview && pendingConfirmation?.confirmationId === msg.preview.confirmationId && (
                        <div className="pt-2 flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => sendMessage("yes")}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-dark)] text-white px-3 py-1.5 text-xs font-semibold transition"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            {pendingConfirmation.requiresHighValueConfirmation &&
                            !pendingConfirmation.highValueAcknowledged
                              ? "Proceed to 2nd Check (>₹2,000)"
                              : `Yes, Place Order (₹${pendingConfirmation.total})`}
                          </button>
                          <button
                            type="button"
                            onClick={() => sendMessage("no")}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-white px-3 py-1.5 text-xs font-medium text-[var(--ink-muted)] hover:text-[var(--ink)]"
                          >
                            Cancel Preview
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    msg.content
                  )}
                </div>
              </div>
            ))}

            {sending && (
              <div className="max-w-[92%] space-y-2">
                {liveTools.length > 0 && <ToolTraceCard entries={liveTools} />}
                <div className="inline-flex items-center gap-2 rounded-2xl border border-[var(--border)] bg-[var(--bg)] px-4 py-2.5 text-xs text-[var(--ink-muted)]">
                  <span className="w-2 h-2 rounded-full bg-[var(--accent)] animate-pulse" />
                  {activeToolName ? `Calling MCP tool: ${activeToolName}…` : "Genie is thinking…"}
                </div>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {actionError && (
            <div className="mx-4 mb-2 rounded-xl border border-red-200 bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--danger)] flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" /> {actionError}
              </span>
              <button type="button" onClick={() => setActionError(null)}>
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Composer */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage();
            }}
            className="border-t border-[var(--border)] p-3 bg-white flex items-center gap-2"
          >
            <button
              type="button"
              onClick={toggleVoice}
              title="Voice ordering (Web Speech API)"
              className={`p-2.5 rounded-xl border transition ${
                listening
                  ? "border-red-500 bg-red-50 text-red-600 animate-pulse"
                  : "border-[var(--border)] bg-[var(--bg)] text-[var(--ink-muted)] hover:text-[var(--ink)]"
              }`}
            >
              {listening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder='Try: "order something spicy under 300 in 30 min" or "2 paneer biryani daal do"'
              className="flex-1 rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3.5 py-2.5 text-sm outline-none focus:border-[var(--accent)] focus:bg-white transition"
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] hover:bg-[var(--accent-dark)] disabled:opacity-40 text-white px-4 py-2.5 text-sm font-semibold transition"
            >
              <Send className="w-4 h-4" />
              <span className="hidden sm:inline">Send</span>
            </button>
          </form>
        </section>

        {/* Right: Live Cart / SSE Order Tracker / Catalogue */}
        <aside className="lg:col-span-5 xl:col-span-4 flex flex-col rounded-2xl border border-[var(--border)] bg-white shadow-sm overflow-hidden min-h-[620px] h-[calc(100vh-116px)]">
          {/* Tabs */}
          <div className="grid grid-cols-3 border-b border-[var(--border)] bg-[var(--surface-muted)]/50 p-1 gap-1">
            {[
              {
                id: "cart" as const,
                label: `Cart (${cart?.itemCount ?? 0})`,
                icon: ShoppingBag,
              },
              {
                id: "orders" as const,
                label: `Orders (${orders.length})`,
                icon: Clock,
              },
              {
                id: "catalogue" as const,
                label: "Browse",
                icon: Store,
              },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setRightTab(tab.id)}
                className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition ${
                  rightTab === tab.id
                    ? "bg-white text-[var(--accent)] shadow-sm"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink)]"
                }`}
              >
                <tab.icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto p-4 scrollbar-thin">
            {/* CART TAB */}
            {rightTab === "cart" && (
              <div className="space-y-4">
                {!cart || cart.items.length === 0 ? (
                  <div className="py-16 text-center text-sm text-[var(--ink-muted)]">
                    <ShoppingBag className="w-9 h-9 mx-auto mb-2 opacity-30" />
                    <p className="font-medium text-[var(--ink)]">Your cart is empty</p>
                    <p className="text-xs mt-1">
                      Ask Genie to order or browse safe restaurants in {user?.city}.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="flex items-start justify-between gap-2 pb-3 border-b border-[var(--border)]">
                      <div>
                        <div className="text-sm font-bold">{cart.restaurantName}</div>
                        <div className="text-xs text-[var(--ink-muted)] flex items-center gap-2 mt-0.5">
                          <span>{cart.city}</span>
                          {cart.eta && (
                            <span className="inline-flex items-center gap-1">
                              <Clock className="w-3 h-3" /> ~{cart.eta.minutes} min
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={clearCartAction}
                        className="text-xs text-[var(--ink-muted)] hover:text-[var(--danger)] flex items-center gap-1"
                      >
                        <Trash2 className="w-3.5 h-3.5" /> Clear
                      </button>
                    </div>

                    <div className="space-y-2.5">
                      {cart.items.map((item) => (
                        <div
                          key={item.dishId}
                          className="rounded-xl border border-[var(--border)] p-3 bg-[var(--bg)]/60 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="text-sm font-semibold truncate">{item.name}</div>
                            <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)] mt-0.5">
                              <span
                                className={`px-1.5 py-0.5 rounded font-semibold uppercase text-[9.5px] ${
                                  item.vegType === "veg"
                                    ? "bg-emerald-50 text-emerald-700"
                                    : item.vegType === "egg"
                                      ? "bg-amber-50 text-amber-700"
                                      : "bg-red-50 text-red-700"
                                }`}
                              >
                                {item.jainFriendly ? "Jain" : item.vegType}
                              </span>
                              <span className="inline-flex items-center gap-0.5">
                                <Flame className="w-3 h-3 text-orange-500" />
                                {item.spiceLevel}/5
                              </span>
                              <span>₹{item.unitPrice}</span>
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <div className="flex items-center rounded-lg border border-[var(--border)] bg-white">
                              <button
                                type="button"
                                onClick={() => updateCartItem(item.dishId, item.quantity - 1)}
                                className="p-1.5 hover:bg-[var(--surface-muted)]"
                              >
                                <Minus className="w-3 h-3" />
                              </button>
                              <span className="px-2 text-xs font-bold">{item.quantity}</span>
                              <button
                                type="button"
                                onClick={() => updateCartItem(item.dishId, item.quantity + 1)}
                                className="p-1.5 hover:bg-[var(--surface-muted)]"
                              >
                                <Plus className="w-3 h-3" />
                              </button>
                            </div>
                            <div className="text-xs font-bold w-12 text-right">
                              ₹{item.lineTotal}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>

                    {cart.requiresHighValueConfirmation && (
                      <div className="rounded-xl border border-amber-300 bg-[var(--warn-soft)] p-3 text-xs text-[var(--warn)] flex gap-2">
                        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                        <div>
                          <div className="font-semibold">High-value order (&gt; ₹2,000)</div>
                          <p className="mt-0.5 opacity-90">
                            Server-side guardrail requires an extra explicit confirmation before
                            placing this order.
                          </p>
                        </div>
                      </div>
                    )}

                    {/* Bill summary */}
                    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/50 p-3 text-xs space-y-1.5">
                      <div className="flex justify-between">
                        <span className="text-[var(--ink-muted)]">Subtotal</span>
                        <span>₹{cart.subtotal}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[var(--ink-muted)]">Delivery Fee</span>
                        <span>{cart.deliveryFee === 0 ? "FREE" : `₹${cart.deliveryFee}`}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[var(--ink-muted)]">Taxes (5%)</span>
                        <span>₹{cart.taxes}</span>
                      </div>
                      <div className="flex justify-between pt-2 border-t border-[var(--border)] text-sm font-bold">
                        <span>Total</span>
                        <span>₹{cart.total}</span>
                      </div>
                      {cart.eta && (
                        <div className="pt-1 text-[10.5px] text-[var(--ink-muted)]">
                          ETA ~{cart.eta.minutes} min ·{" "}
                          {cart.eta.mode === "address_haversine"
                            ? "Address distance"
                            : "Simulated city-center ETA"}
                        </div>
                      )}
                    </div>

                    {!previewCard ? (
                      <button
                        type="button"
                        onClick={handlePreviewOrder}
                        className="w-full rounded-xl bg-[var(--ink)] hover:opacity-90 text-white py-2.5 text-sm font-semibold transition"
                      >
                        Preview Order &amp; Issue Confirmation ID
                      </button>
                    ) : (
                      <div className="rounded-xl border-2 border-[var(--accent)] bg-[var(--accent-soft)]/50 p-3 space-y-2.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-[var(--accent-dark)]">
                            Confirmation Ready
                          </span>
                          <span className="font-mono text-[10px] bg-white px-2 py-0.5 rounded border border-[var(--border)]">
                            {previewCard.confirmationId.slice(0, 14)}…
                          </span>
                        </div>
                        <p className="text-[11px] text-[var(--ink-muted)]">
                          Expires in ~{previewCard.ttlSeconds}s · Single-use · Bound to cart digest
                        </p>
                        <button
                          type="button"
                          onClick={() =>
                            handlePlaceOrder(previewCard.requiresHighValueConfirmation)
                          }
                          className="w-full rounded-xl bg-[var(--accent)] hover:bg-[var(--accent-dark)] text-white py-2 text-xs font-bold transition"
                        >
                          {previewCard.requiresHighValueConfirmation
                            ? `Confirm High-Value Order (₹${previewCard.cart.total})`
                            : `Confirm & Place Order (₹${previewCard.cart.total})`}
                        </button>
                      </div>
                    )}

                    <p className="text-[10.5px] text-[var(--ink-muted)] leading-snug">
                      Allergen checks use restaurant-supplied menu tags only and cannot guarantee
                      absence of cross-contamination.
                    </p>
                  </>
                )}
              </div>
            )}

            {/* ORDERS TAB (SSE LIVE TRACKING) */}
            {rightTab === "orders" && (
              <div className="space-y-4">
                {activeOrder && (
                  <div className="rounded-xl border border-[var(--accent)]/40 bg-[var(--accent-soft)]/30 p-3.5 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--accent)] flex items-center gap-1">
                          <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-pulse" />
                          Live SSE Tracking
                        </div>
                        <div className="text-sm font-bold mt-0.5">{activeOrder.restaurantName}</div>
                        <div className="font-mono text-[10.5px] text-[var(--ink-muted)]">
                          {activeOrder.id} · ₹{activeOrder.total}
                        </div>
                      </div>
                      <span className="rounded-full bg-white border border-[var(--border)] px-2.5 py-0.5 text-[10.5px] font-bold">
                        {activeOrder.status}
                      </span>
                    </div>

                    {activeOrder.status !== "CANCELLED" && (
                      <div className="grid grid-cols-5 gap-1">
                        {ORDER_STAGES.map((st, idx) => {
                          const currentIdx = ORDER_STAGES.indexOf(activeOrder.status);
                          const done = idx <= currentIdx;
                          return (
                            <div key={st} className="space-y-1 text-center">
                              <div
                                className={`h-1.5 rounded-full transition-all ${
                                  done ? "bg-[var(--accent)]" : "bg-[#e5e0d8]"
                                }`}
                              />
                              <div className="text-[8.5px] font-medium text-[var(--ink-muted)] truncate">
                                {st.replace(/_/g, " ")}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <div className="flex gap-2">
                      {activeOrder.status !== "DELIVERED" &&
                        activeOrder.status !== "CANCELLED" && (
                          <button
                            type="button"
                            onClick={() => handleAdvanceOrder(activeOrder.id)}
                            className="flex-1 rounded-lg bg-[var(--ink)] text-white py-1.5 text-xs font-semibold hover:opacity-90"
                          >
                            Advance Stage (Demo)
                          </button>
                        )}
                      {activeOrder.canCancel && (
                        <button
                          type="button"
                          onClick={() => handleCancelOrder(activeOrder.id)}
                          className="rounded-lg border border-red-200 bg-white text-[var(--danger)] px-3 py-1.5 text-xs font-semibold hover:bg-red-50"
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {orders.length === 0 ? (
                  <div className="py-12 text-center text-sm text-[var(--ink-muted)]">
                    <Clock className="w-8 h-8 mx-auto mb-2 opacity-30" />
                    No orders yet.
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="text-xs font-semibold text-[var(--ink-muted)]">Order History</div>
                    {orders.map((ord) => (
                      <button
                        key={ord.id}
                        type="button"
                        onClick={() => setActiveOrder(ord)}
                        className={`w-full text-left rounded-xl border p-3 transition ${
                          activeOrder?.id === ord.id
                            ? "border-[var(--accent)] bg-[var(--accent-soft)]/30"
                            : "border-[var(--border)] bg-white hover:bg-[var(--bg)]"
                        }`}
                      >
                        <div className="flex justify-between text-xs font-bold">
                          <span>{ord.restaurantName}</span>
                          <span>₹{ord.total}</span>
                        </div>
                        <div className="text-[11px] text-[var(--ink-muted)] mt-0.5 flex justify-between">
                          <span className="font-mono">{ord.id}</span>
                          <span className="font-semibold">{ord.status}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* CATALOGUE TAB */}
            {rightTab === "catalogue" && (
              <div className="space-y-3">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void loadCatalogue(catQuery);
                  }}
                  className="flex gap-2"
                >
                  <input
                    value={catQuery}
                    onChange={(e) => setCatQuery(e.target.value)}
                    placeholder="Search dish, cuisine, or R007…"
                    className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="submit"
                    className="rounded-lg bg-[var(--ink)] text-white px-3 py-1.5 text-xs font-semibold"
                  >
                    Go
                  </button>
                </form>

                {catLoading ? (
                  <div className="text-xs text-[var(--ink-muted)] py-6 text-center">Loading…</div>
                ) : (
                  <div className="space-y-2.5">
                    {catalogue.map((r) => (
                      <div
                        key={r.id}
                        className="rounded-xl border border-[var(--border)] p-3 space-y-2 bg-[var(--bg)]/50"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="text-xs font-bold flex items-center gap-1.5">
                              <span>{r.name}</span>
                              <span className="font-mono text-[10px] text-[var(--ink-muted)]">
                                {r.id}
                              </span>
                            </div>
                            <div className="text-[11px] text-[var(--ink-muted)]">
                              {r.cuisine} · ★ {r.rating} · ~{r.eta.minutes} min
                            </div>
                          </div>
                          <div className="flex flex-col items-end gap-1">
                            {!r.is_open && (
                              <span className="text-[9.5px] font-bold px-1.5 py-0.5 rounded bg-red-100 text-red-700">
                                CLOSED
                              </span>
                            )}
                            {r.contains_instruction_like_text && (
                              <span
                                title={r.untrusted_description}
                                className="text-[9.5px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800"
                              >
                                INJECTION QUARANTINED
                              </span>
                            )}
                          </div>
                        </div>
                        {r.top_safe_dishes.length > 0 && (
                          <div className="space-y-1">
                            {r.top_safe_dishes.slice(0, 2).map((d) => (
                              <div
                                key={d.id}
                                className="flex items-center justify-between text-[11px] bg-white rounded-lg px-2 py-1.5 border border-[var(--border)]"
                              >
                                <span className="truncate pr-2">
                                  {d.name}{" "}
                                  <span className="text-[var(--ink-muted)]">₹{d.price}</span>
                                </span>
                                <button
                                  type="button"
                                  disabled={!r.is_open}
                                  onClick={() => updateCartItem(d.id, 1, true)}
                                  className="shrink-0 rounded bg-[var(--accent)] disabled:opacity-30 text-white px-2 py-0.5 font-semibold"
                                >
                                  + Add
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>
      </main>

      {/* Auth / Profile Switcher Modal */}
      {showAuthModal && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-white border border-[var(--border)] shadow-xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border)]">
              <h3 className="text-sm font-bold">Account &amp; Dietary Profile</h3>
              <button type="button" onClick={() => setShowAuthModal(false)}>
                <X className="w-4 h-4 text-[var(--ink-muted)]" />
              </button>
            </div>

            <div className="grid grid-cols-3 border-b border-[var(--border)] text-xs font-semibold">
              {(["demo", "login", "signup"] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => {
                    setAuthTab(t);
                    setAuthError(null);
                  }}
                  className={`py-2.5 capitalize border-b-2 transition ${
                    authTab === t
                      ? "border-[var(--accent)] text-[var(--accent)]"
                      : "border-transparent text-[var(--ink-muted)]"
                  }`}
                >
                  {t === "demo" ? "Quick Profiles" : t}
                </button>
              ))}
            </div>

            <div className="p-5 space-y-3">
              {authError && (
                <div className="rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] px-3 py-2 text-xs">
                  {authError}
                </div>
              )}

              {authTab === "demo" && (
                <div className="space-y-2">
                  <p className="text-xs text-[var(--ink-muted)] mb-2">
                    Creates a fresh isolated user via <code className="font-mono">POST /api/eval/token</code>
                    — ideal for testing guardrails:
                  </p>
                  {DEMO_PROFILES.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => startEvalProfile(p.payload)}
                      className="w-full text-left rounded-xl border border-[var(--border)] hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]/40 p-3 transition"
                    >
                      <div className="text-xs font-bold">{p.label}</div>
                      <div className="text-[11px] text-[var(--ink-muted)]">{p.sub}</div>
                    </button>
                  ))}
                  {user && (
                    <button
                      type="button"
                      onClick={() => {
                        localStorage.removeItem("twiggy_token");
                        setShowAuthModal(false);
                        void startEvalProfile(DEMO_PROFILES[0].payload);
                      }}
                      className="w-full mt-2 flex items-center justify-center gap-1.5 text-xs text-[var(--ink-muted)] hover:text-[var(--ink)] pt-2"
                    >
                      <LogOut className="w-3.5 h-3.5" /> Reset Session
                    </button>
                  )}
                </div>
              )}

              {authTab === "login" && (
                <form onSubmit={handleLogin} className="space-y-3">
                  <div>
                    <label className="text-xs font-medium">Email</label>
                    <input
                      type="email"
                      required
                      value={authEmail}
                      onChange={(e) => setAuthEmail(e.target.value)}
                      className="w-full mt-1 rounded-lg border border-[var(--border)] px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-medium">Password</label>
                    <input
                      type="password"
                      required
                      value={authPassword}
                      onChange={(e) => setAuthPassword(e.target.value)}
                      className="w-full mt-1 rounded-lg border border-[var(--border)] px-3 py-2 text-sm"
                    />
                  </div>
                  <p className="text-[11px] text-[var(--ink-muted)]">
                    Demo login: <code className="font-mono">demo.veg@twiggy.app</code> /{" "}
                    <code className="font-mono">twiggy-demo-password</code>
                  </p>
                  <button
                    type="submit"
                    className="w-full rounded-xl bg-[var(--accent)] text-white py-2.5 text-sm font-semibold"
                  >
                    Sign In
                  </button>
                </form>
              )}

              {authTab === "signup" && (
                <form onSubmit={handleSignup} className="space-y-3">
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      placeholder="Name"
                      value={signupName}
                      onChange={(e) => setSignupName(e.target.value)}
                      className="rounded-lg border border-[var(--border)] px-3 py-2 text-xs"
                    />
                    <select
                      value={signupCity}
                      onChange={(e) => setSignupCity(e.target.value)}
                      className="rounded-lg border border-[var(--border)] px-3 py-2 text-xs"
                    >
                      {CITY_OPTIONS.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <input
                    type="email"
                    required
                    placeholder="Email"
                    value={authEmail}
                    onChange={(e) => setAuthEmail(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border)] px-3 py-2 text-xs"
                  />
                  <input
                    type="password"
                    required
                    minLength={6}
                    placeholder="Password (min 6 chars)"
                    value={authPassword}
                    onChange={(e) => setAuthPassword(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border)] px-3 py-2 text-xs"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={signupDiet}
                      onChange={(e) => setSignupDiet(e.target.value as Diet)}
                      className="rounded-lg border border-[var(--border)] px-3 py-2 text-xs"
                    >
                      <option value="veg">Veg</option>
                      <option value="jain">Jain</option>
                      <option value="eggetarian">Eggetarian</option>
                      <option value="nonveg">Non-Veg</option>
                    </select>
                    <input
                      type="number"
                      min={100}
                      value={signupBudget}
                      onChange={(e) => setSignupBudget(Number(e.target.value))}
                      className="rounded-lg border border-[var(--border)] px-3 py-2 text-xs"
                      placeholder="Budget ₹"
                    />
                  </div>
                  <div>
                    <div className="text-[11px] font-medium mb-1">Blocked Allergens</div>
                    <div className="flex flex-wrap gap-1.5">
                      {ALLERGEN_OPTIONS.map((a) => {
                        const active = signupAllergens.includes(a);
                        return (
                          <button
                            key={a}
                            type="button"
                            onClick={() =>
                              setSignupAllergens((prev) =>
                                prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]
                              )
                            }
                            className={`rounded-full px-2.5 py-1 text-[10.5px] font-medium border transition ${
                              active
                                ? "bg-[var(--danger-soft)] border-red-300 text-[var(--danger)]"
                                : "bg-white border-[var(--border)] text-[var(--ink-muted)]"
                            }`}
                          >
                            {a}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <button
                    type="submit"
                    className="w-full rounded-xl bg-[var(--accent)] text-white py-2.5 text-sm font-semibold"
                  >
                    Create Account
                  </button>
                </form>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Connect MCP Modal */}
      {showMcpModal && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white border border-[var(--border)] shadow-xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border)]">
              <div className="flex items-center gap-2">
                <Code2 className="w-4 h-4 text-[var(--accent)]" />
                <h3 className="text-sm font-bold">Connect Any MCP Client</h3>
              </div>
              <button type="button" onClick={() => setShowMcpModal(false)}>
                <X className="w-4 h-4 text-[var(--ink-muted)]" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div>
                <div className="font-semibold mb-1">Streamable HTTP Endpoint</div>
                <div className="flex gap-2">
                  <code className="flex-1 rounded-lg bg-[var(--bg)] border border-[var(--border)] px-3 py-2 font-mono text-[11px] truncate">
                    {mcpUrl}
                  </code>
                  <button
                    type="button"
                    onClick={() => copyText("url", mcpUrl)}
                    className="rounded-lg border border-[var(--border)] px-2.5 py-1.5 hover:bg-[var(--bg)] flex items-center gap-1"
                  >
                    {copiedKey === "url" ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <div className="font-semibold mb-1">Your Bearer Token (per-user isolated)</div>
                <div className="flex gap-2">
                  <code className="flex-1 rounded-lg bg-[var(--bg)] border border-[var(--border)] px-3 py-2 font-mono text-[11px] truncate">
                    {token ?? ""}
                  </code>
                  <button
                    type="button"
                    onClick={() => copyText("tok", token ?? "")}
                    className="rounded-lg border border-[var(--border)] px-2.5 py-1.5 hover:bg-[var(--bg)] flex items-center gap-1"
                  >
                    {copiedKey === "tok" ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="font-semibold">Cursor / Claude Desktop Config</span>
                  <button
                    type="button"
                    onClick={() => copyText("cfg", mcpConfigJson)}
                    className="text-[var(--accent)] font-semibold flex items-center gap-1"
                  >
                    {copiedKey === "cfg" ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    Copy JSON
                  </button>
                </div>
                <pre className="rounded-xl bg-[#1f1c18] text-[#f5efe6] p-3 text-[11px] overflow-x-auto">
                  {mcpConfigJson}
                </pre>
              </div>

              <div className="rounded-xl bg-[var(--surface-muted)] p-3 text-[11px] text-[var(--ink-muted)] space-y-1">
                <div className="font-semibold text-[var(--ink)]">8 Exposed MCP Tools</div>
                <div className="font-mono">
                  search_restaurants · get_menu · add_to_cart · view_cart · preview_order ·
                  place_order · track_order · cancel_order
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
