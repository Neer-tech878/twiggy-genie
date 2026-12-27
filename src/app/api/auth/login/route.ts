import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { AUTH_COOKIE_NAME, AuthError, loginUser } from "@/lib/auth";

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { token, user } = await loginUser(body);
    const res = NextResponse.json({ token, user });
    res.cookies.set(AUTH_COOKIE_NAME, token, {
      httpOnly: false,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 30 * 24 * 60 * 60,
    });
    return res;
  } catch (err) {
    if (err instanceof ZodError) {
      return NextResponse.json({ error: "Invalid login payload.", details: err.flatten() }, { status: 400 });
    }
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: err instanceof Error ? err.message : "Login failed." }, { status: 500 });
  }
}
