import { NextResponse } from "next/server";
import { AuthError, requireUserFromRequest } from "@/lib/auth";
import { CommerceError, getMenu } from "@/lib/commerce";

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireUserFromRequest(req);
    const { id } = await context.params;
    const url = new URL(req.url);
    const menu = await getMenu(user, {
      restaurantId: id,
      query: url.searchParams.get("query") ?? undefined,
      maxPrice: url.searchParams.get("max_price") ? Number(url.searchParams.get("max_price")) : undefined,
      includeUnsafe: url.searchParams.get("include_unsafe") === "true",
    });
    return NextResponse.json(menu);
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: err.message, code: err.code, policy_checks: err.policyChecks },
        { status: err.status }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Menu fetch failed." },
      { status: 500 }
    );
  }
}
