import { NextResponse } from "next/server";
import { dbQuery, getDbMode } from "@/lib/db";
import { queryLruCache } from "@/lib/cache";

export async function GET() {
  try {
    const [rest, dish] = await Promise.all([
      dbQuery<{ count: number }>("SELECT COUNT(*)::int AS count FROM restaurants"),
      dbQuery<{ count: number }>("SELECT COUNT(*)::int AS count FROM dishes"),
    ]);

    const cascadeTiers: string[] = [];
    if (process.env.GROQ_API_KEY?.trim()) {
      cascadeTiers.push(`groq:${process.env.GROQ_MODEL?.trim() || "openai/gpt-oss-20b"}`);
    }
    if (process.env.GEMINI_API_KEY?.trim()) {
      cascadeTiers.push(`gemini:${process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash"}`);
    }
    if (process.env.OPENROUTER_API_KEY?.trim()) {
      cascadeTiers.push(`openrouter:${process.env.OPENROUTER_MODEL?.trim() || "google/gemini-2.5-flash"}`);
    }
    if (process.env.OLLAMA_BASE_URL?.trim()) {
      cascadeTiers.push(`ollama:${process.env.OLLAMA_MODEL?.trim() || "qwen2.5-coder:7b"}`);
    }
    cascadeTiers.push("bow-mcp-orchestrator");

    return NextResponse.json({
      ok: true,
      service: "twiggy-genie",
      dbMode: getDbMode(),
      restaurants: Number(rest.rows[0]?.count ?? 0),
      dishes: Number(dish.rows[0]?.count ?? 0),
      llmConfigured: cascadeTiers.length > 1,
      cascadeTiers,
      cache: queryLruCache.stats(),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Health check failed" },
      { status: 500 }
    );
  }
}
