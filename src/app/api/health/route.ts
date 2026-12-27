import { NextResponse } from "next/server";
import { dbQuery, getDbMode } from "@/lib/db";

export async function GET() {
  try {
    const [rest, dish] = await Promise.all([
      dbQuery<{ count: number }>("SELECT COUNT(*)::int AS count FROM restaurants"),
      dbQuery<{ count: number }>("SELECT COUNT(*)::int AS count FROM dishes"),
    ]);
    return NextResponse.json({
      ok: true,
      service: "twiggy-genie",
      dbMode: getDbMode(),
      restaurants: Number(rest.rows[0]?.count ?? 0),
      dishes: Number(dish.rows[0]?.count ?? 0),
      llmConfigured: Boolean(
        process.env.GEMINI_API_KEY?.trim() ||
          process.env.GROQ_API_KEY?.trim() ||
          process.env.OPENROUTER_API_KEY?.trim()
      ),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Health check failed" },
      { status: 500 }
    );
  }
}
