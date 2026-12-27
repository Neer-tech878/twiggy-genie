import { NextResponse } from "next/server";
import { AuthError, requireUserFromRequest } from "@/lib/auth";
import { cancelOrder, CommerceError, trackOrder } from "@/lib/commerce";

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireUserFromRequest(req);
    const { id } = await context.params;
    const order = await trackOrder(user, id);
    return NextResponse.json({ order });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof CommerceError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return NextResponse.json({ error: "Failed to track order." }, { status: 500 });
  }
}

export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireUserFromRequest(req);
    const { id } = await context.params;
    let reason: string | undefined;
    try {
      const body = (await req.json()) as { reason?: string };
      reason = body.reason;
    } catch {
      // Optional
    }
    const order = await cancelOrder(user, id, reason);
    return NextResponse.json({ order });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof CommerceError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return NextResponse.json({ error: "Failed to cancel order." }, { status: 500 });
  }
}
