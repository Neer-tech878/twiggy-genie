import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { createEvalUserAndToken } from "@/lib/auth";

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { token, user } = await createEvalUserAndToken(body);
    return NextResponse.json(
      {
        token,
        user_id: user.userId,
        profile: {
          diet: user.diet,
          allergens: user.allergens,
          city: user.city,
          budget: user.defaultBudget,
        },
      },
      { status: 201 }
    );
  } catch (err) {
    if (err instanceof ZodError) {
      return NextResponse.json(
        {
          error: "Invalid eval token profile payload.",
          details: err.flatten(),
        },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create eval token." },
      { status: 500 }
    );
  }
}
