import { NextResponse } from "next/server";
import { AuthError, requireUserFromRequest } from "@/lib/auth";
import { addToCart, clearCart, CommerceError, viewCart } from "@/lib/commerce";

export async function GET(req: Request) {
  try {
    const user = await requireUserFromRequest(req);
    const cart = await viewCart(user);
    return NextResponse.json({ cart });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Failed to load cart." }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const user = await requireUserFromRequest(req);
    const body = (await req.json()) as {
      dish_id?: string;
      dishId?: string;
      quantity?: number;
      mode?: "add" | "set";
      replace_cart_if_different_restaurant?: boolean;
    };
    const dishId = body.dish_id ?? body.dishId ?? "";
    const result = await addToCart(user, {
      dishId,
      quantity: body.quantity ?? 1,
      mode: body.mode ?? "add",
      replaceCartIfDifferentRestaurant: body.replace_cart_if_different_restaurant,
    });
    return NextResponse.json(result);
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
    return NextResponse.json({ error: "Failed to update cart." }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  try {
    const user = await requireUserFromRequest(req);
    const cart = await clearCart(user);
    return NextResponse.json({ cart });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Failed to clear cart." }, { status: 500 });
  }
}
