import { NextResponse } from "next/server";
import { AuthError, requireUserFromRequest } from "@/lib/auth";
import { CommerceError, listOrders, placeOrder } from "@/lib/commerce";

export async function GET(req: Request) {
  try {
    const user = await requireUserFromRequest(req);
    const orders = await listOrders(user, 20);
    return NextResponse.json({ orders });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Failed to list orders." }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const user = await requireUserFromRequest(req);
    const body = (await req.json()) as {
      confirmation_id?: string;
      confirmationId?: string;
      confirm_high_value?: boolean;
      confirmHighValue?: boolean;
      delivery_address?: string;
      deliveryAddress?: string;
    };
    const order = await placeOrder(user, {
      confirmationId: body.confirmation_id ?? body.confirmationId ?? "",
      confirmHighValue: body.confirm_high_value ?? body.confirmHighValue,
      deliveryAddress: body.delivery_address ?? body.deliveryAddress,
    });
    return NextResponse.json({ order }, { status: 201 });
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
    return NextResponse.json({ error: "Failed to place order." }, { status: 500 });
  }
}
