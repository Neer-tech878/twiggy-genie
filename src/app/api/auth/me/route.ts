import { NextResponse } from "next/server";
import { AuthError, extractBearerToken, requireUserFromRequest } from "@/lib/auth";
import { getUserPreferenceMemory } from "@/lib/commerce";

export async function GET(req: Request) {
  try {
    const user = await requireUserFromRequest(req);
    const memory = await getUserPreferenceMemory(user);
    return NextResponse.json({
      user,
      token: extractBearerToken(req),
      memory,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Failed to load profile." }, { status: 500 });
  }
}
