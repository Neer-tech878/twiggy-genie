import { dbQuery, withTransaction } from "./db";
import {
  generateId,
  generateOpaqueToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from "./crypto";
import { normalizeAllergenList } from "./policy";
import {
  type Diet,
  type UserProfile,
  EvalTokenRequestSchema,
  LoginRequestSchema,
  ProfileUpdateSchema,
  SignupRequestSchema,
} from "./types";

const SESSION_TTL_DAYS = 30;
export const AUTH_COOKIE_NAME = "twiggy_token";

interface JoinedProfileRow {
  user_id: string;
  email: string;
  is_eval: boolean;
  name: string;
  city: string;
  address: string | null;
  lat: number | null;
  lng: number | null;
  diet: Diet;
  allergens: string[] | string;
  default_budget: number;
}

function mapProfileRow(row: JoinedProfileRow): UserProfile {
  const allergens = Array.isArray(row.allergens)
    ? row.allergens
    : typeof row.allergens === "string"
      ? (JSON.parse(row.allergens) as string[])
      : [];
  return {
    userId: row.user_id,
    email: row.email,
    name: row.name,
    city: row.city,
    address: row.address,
    lat: row.lat !== null && row.lat !== undefined ? Number(row.lat) : null,
    lng: row.lng !== null && row.lng !== undefined ? Number(row.lng) : null,
    diet: row.diet,
    allergens: normalizeAllergenList(allergens),
    defaultBudget: Number(row.default_budget),
    isEval: Boolean(row.is_eval),
  };
}

export class AuthError extends Error {
  status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.status = status;
  }
}

async function issueSessionToken(userId: string): Promise<string> {
  const rawToken = generateOpaqueToken("twg");
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
  await dbQuery(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)`,
    [tokenHash, userId, expiresAt.toISOString()]
  );
  return rawToken;
}

export async function getUserByToken(rawToken: string | null | undefined): Promise<UserProfile | null> {
  if (!rawToken || !rawToken.trim()) return null;
  const clean = rawToken.trim();
  const tokenHash = hashToken(clean);
  const res = await dbQuery<JoinedProfileRow>(
    `SELECT u.id AS user_id, u.email, u.is_eval,
            p.name, p.city, p.address, p.lat, p.lng, p.diet, p.allergens, p.default_budget
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       JOIN profiles p ON p.user_id = u.id
      WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
    [tokenHash]
  );
  if (res.rows.length === 0) return null;
  return mapProfileRow(res.rows[0]);
}

export function extractBearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization") || req.headers.get("Authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim() || null;
  }
  const cookieHeader = req.headers.get("cookie");
  if (cookieHeader) {
    const parts = cookieHeader.split(";");
    for (const part of parts) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k === AUTH_COOKIE_NAME && v) {
        return decodeURIComponent(v);
      }
    }
  }
  return null;
}

export async function requireUserFromRequest(req: Request): Promise<UserProfile> {
  const token = extractBearerToken(req);
  if (!token) {
    throw new AuthError("Missing Authorization Bearer token.", 401);
  }
  const user = await getUserByToken(token);
  if (!user) {
    throw new AuthError("Invalid or expired bearer token.", 401);
  }
  return user;
}

export async function getUserProfileById(userId: string): Promise<UserProfile | null> {
  const res = await dbQuery<JoinedProfileRow>(
    `SELECT u.id AS user_id, u.email, u.is_eval,
            p.name, p.city, p.address, p.lat, p.lng, p.diet, p.allergens, p.default_budget
       FROM users u
       JOIN profiles p ON p.user_id = u.id
      WHERE u.id = $1`,
    [userId]
  );
  if (res.rows.length === 0) return null;
  return mapProfileRow(res.rows[0]);
}

/**
 * Required automated evaluation contract:
 * POST /api/eval/token -> creates a FRESH isolated user with the supplied profile
 * and returns a bearer token usable against /mcp and all commerce endpoints.
 */
export async function createEvalUserAndToken(input: unknown): Promise<{
  token: string;
  user: UserProfile;
}> {
  const parsed = EvalTokenRequestSchema.parse(input);
  const userId = generateId("eval");
  const email = `${userId}@eval.twiggy.local`;
  const rawToken = generateOpaqueToken("twg_eval");
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const allergens = normalizeAllergenList(parsed.allergens);
  const displayName =
    parsed.name || `Eval (${parsed.diet}${allergens.length ? `, no ${allergens.join("/")}` : ""})`;

  await withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO users (id, email, password_hash, is_eval) VALUES ($1, $2, NULL, TRUE)`,
      [userId, email]
    );
    await tx.query(
      `INSERT INTO profiles (user_id, name, city, address, lat, lng, diet, allergens, default_budget)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [
        userId,
        displayName,
        parsed.city,
        parsed.address ?? null,
        parsed.lat ?? null,
        parsed.lng ?? null,
        parsed.diet,
        JSON.stringify(allergens),
        Math.round(parsed.budget),
      ]
    );
    await tx.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)`,
      [tokenHash, userId, expiresAt.toISOString()]
    );
  });

  const user: UserProfile = {
    userId,
    email,
    name: displayName,
    city: parsed.city,
    address: parsed.address ?? null,
    lat: parsed.lat ?? null,
    lng: parsed.lng ?? null,
    diet: parsed.diet,
    allergens,
    defaultBudget: Math.round(parsed.budget),
    isEval: true,
  };

  return { token: rawToken, user };
}

export async function signupUser(input: unknown): Promise<{
  token: string;
  user: UserProfile;
}> {
  const parsed = SignupRequestSchema.parse(input);
  const email = parsed.email.toLowerCase();

  const existing = await dbQuery<{ id: string }>("SELECT id FROM users WHERE email = $1", [email]);
  if (existing.rows.length > 0) {
    throw new AuthError("An account with this email already exists.", 409);
  }

  const userId = generateId("usr");
  const pwHash = await hashPassword(parsed.password);
  const allergens = normalizeAllergenList(parsed.allergens);
  const rawToken = generateOpaqueToken("twg");
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);

  await withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO users (id, email, password_hash, is_eval) VALUES ($1, $2, $3, FALSE)`,
      [userId, email, pwHash]
    );
    await tx.query(
      `INSERT INTO profiles (user_id, name, city, address, lat, lng, diet, allergens, default_budget)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [
        userId,
        parsed.name,
        parsed.city,
        parsed.address ?? null,
        parsed.lat ?? null,
        parsed.lng ?? null,
        parsed.diet,
        JSON.stringify(allergens),
        Math.round(parsed.defaultBudget),
      ]
    );
    await tx.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)`,
      [tokenHash, userId, expiresAt.toISOString()]
    );
  });

  const user: UserProfile = {
    userId,
    email,
    name: parsed.name,
    city: parsed.city,
    address: parsed.address ?? null,
    lat: parsed.lat ?? null,
    lng: parsed.lng ?? null,
    diet: parsed.diet,
    allergens,
    defaultBudget: Math.round(parsed.defaultBudget),
    isEval: false,
  };
  return { token: rawToken, user };
}

export async function loginUser(input: unknown): Promise<{
  token: string;
  user: UserProfile;
}> {
  const parsed = LoginRequestSchema.parse(input);
  const email = parsed.email.toLowerCase();

  const res = await dbQuery<{ id: string; password_hash: string | null }>(
    `SELECT id, password_hash FROM users WHERE email = $1`,
    [email]
  );
  if (res.rows.length === 0 || !res.rows[0].password_hash) {
    throw new AuthError("Invalid email or password.", 401);
  }
  const ok = await verifyPassword(parsed.password, res.rows[0].password_hash);
  if (!ok) {
    throw new AuthError("Invalid email or password.", 401);
  }

  const token = await issueSessionToken(res.rows[0].id);
  const user = await getUserProfileById(res.rows[0].id);
  if (!user) throw new AuthError("Profile not found.", 404);
  return { token, user };
}

export async function updateUserProfile(
  userId: string,
  input: unknown
): Promise<UserProfile> {
  const parsed = ProfileUpdateSchema.parse(input);
  const current = await getUserProfileById(userId);
  if (!current) throw new AuthError("User not found.", 404);

  const next = {
    name: parsed.name ?? current.name,
    city: parsed.city ?? current.city,
    address: parsed.address !== undefined ? parsed.address : current.address,
    lat: parsed.lat !== undefined ? parsed.lat : current.lat,
    lng: parsed.lng !== undefined ? parsed.lng : current.lng,
    diet: parsed.diet ?? current.diet,
    allergens:
      parsed.allergens !== undefined
        ? normalizeAllergenList(parsed.allergens)
        : current.allergens,
    defaultBudget:
      parsed.defaultBudget !== undefined
        ? Math.round(parsed.defaultBudget)
        : current.defaultBudget,
  };

  await dbQuery(
    `UPDATE profiles
        SET name = $2, city = $3, address = $4, lat = $5, lng = $6,
            diet = $7, allergens = $8::jsonb, default_budget = $9, updated_at = NOW()
      WHERE user_id = $1`,
    [
      userId,
      next.name,
      next.city,
      next.address,
      next.lat,
      next.lng,
      next.diet,
      JSON.stringify(next.allergens),
      next.defaultBudget,
    ]
  );

  return {
    ...current,
    ...next,
  };
}
