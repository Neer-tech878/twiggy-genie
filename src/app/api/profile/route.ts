import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { AuthError, requireUserFromRequest, updateUserProfile } from "@/lib/auth";

export async function GET(req: Request) {
  try {
    const user = await requireUserFromRequest(req);
    return NextResponse.json({ profile: user });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Failed to load profile." }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  try {
    const user = await requireUserFromRequest(req);
    const body = await req.json();
    const updated = await updateUserProfile(user.userId, body);
    return NextResponse.json({ profile: updated });
  } catch (err) {
    if (err instanceof ZodError) {
      return NextResponse.json({ error: "Invalid profile update.", details: err.flatten() }, { status: 400 });
    }
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Failed to update profile." }, { status: 500 });
  }
}
