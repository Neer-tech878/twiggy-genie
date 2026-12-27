import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { AUTH_COOKIE_NAME, AuthError, signupUser } from "@/lib/auth";

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { token, user } = await signupUser(body);
    const res = NextResponse.json({ token, user }, { status: 201 });
    res.cookies.set(AUTH_COOKIE_NAME, token, {
      httpOnly: false, // readable by client so user can copy MCP bearer token easily
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 30 * 24 * 60 * 60,
    });
    return res;
  } catch (err) {
    if (err instanceof ZodError) {
      return NextResponse.json({ error: "Invalid signup payload.", details: err.flatten() }, { status: 400 });
    }
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: err instanceof Error ? err.message : "Signup failed." }, { status: 500 });
  }
}
