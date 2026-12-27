import { NextResponse } from "next/server";
import { AuthError, requireUserFromRequest } from "@/lib/auth";
import { CommerceError, previewOrder } from "@/lib/commerce";

export async function POST(req: Request) {
  try {
    const user = await requireUserFromRequest(req);
    let deliveryAddress: string | undefined;
    try {
      const body = (await req.json()) as { delivery_address?: string; deliveryAddress?: string };
      deliveryAddress = body.delivery_address ?? body.deliveryAddress;
    } catch {
      // Optional empty body
    }
    const preview = await previewOrder(user, deliveryAddress);
    return NextResponse.json(preview);
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: err.message, code: err.code, policy_checks: err.policyChecks, details: err.details },
        { status: err.status }
      );
    }
    return NextResponse.json({ error: "Failed to preview order." }, { status: 500 });
  }
}
