import { NextResponse } from "next/server";
import { AuthError, requireUserFromRequest } from "@/lib/auth";
import { advanceOrderStatus, CommerceError } from "@/lib/commerce";

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireUserFromRequest(req);
    const { id } = await context.params;
    const order = await advanceOrderStatus(user, id);
    return NextResponse.json({ order });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof CommerceError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return NextResponse.json({ error: "Failed to advance order." }, { status: 500 });
  }
}
