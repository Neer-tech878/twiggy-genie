import { NextResponse } from "next/server";
import { AuthError, requireUserFromRequest } from "@/lib/auth";
import { searchRestaurants } from "@/lib/commerce";

export async function GET(req: Request) {
  try {
    const user = await requireUserFromRequest(req);
    const url = new URL(req.url);
    const res = await searchRestaurants(user, {
      query: url.searchParams.get("query") ?? undefined,
      city: url.searchParams.get("city") ?? undefined,
      cuisine: url.searchParams.get("cuisine") ?? undefined,
      maxPrice: url.searchParams.get("max_price") ? Number(url.searchParams.get("max_price")) : undefined,
      minRating: url.searchParams.get("min_rating") ? Number(url.searchParams.get("min_rating")) : undefined,
      maxEtaMinutes: url.searchParams.get("max_eta_minutes")
        ? Number(url.searchParams.get("max_eta_minutes"))
        : undefined,
      minSpice: url.searchParams.get("min_spice") ? Number(url.searchParams.get("min_spice")) : undefined,
      maxSpice: url.searchParams.get("max_spice") ? Number(url.searchParams.get("max_spice")) : undefined,
      onlyOpen: url.searchParams.get("only_open") === "true",
      limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 12,
    });
    return NextResponse.json(res);
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Restaurant search failed." },
      { status: 500 }
    );
  }
}
