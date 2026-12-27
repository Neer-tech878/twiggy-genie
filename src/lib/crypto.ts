import crypto from "node:crypto";
import bcrypt from "bcryptjs";

const DEV_SECRET = "twiggy-genie-local-dev-secret-change-in-production-32b";

function getSecret(): string {
  const env = process.env.AUTH_SECRET?.trim();
  if (env && env.length >= 16) return env;
  if (process.env.NODE_ENV === "production") {
    console.warn("[auth] AUTH_SECRET is missing or short; set a 32+ char secret in production.");
  }
  return DEV_SECRET;
}

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export function hmacHex(input: string): string {
  return crypto.createHmac("sha256", getSecret()).update(input, "utf8").digest("hex");
}

export function generateOpaqueToken(prefix = "twg"): string {
  const random = crypto.randomBytes(24).toString("base64url");
  return `${prefix}_${random}`;
}

export function hashToken(rawToken: string): string {
  return sha256Hex(`token:${rawToken}`);
}

export function hashConfirmationId(rawId: string): string {
  return sha256Hex(`confirm:${rawId}`);
}

export function computeCartDigest(payload: {
  userId: string;
  restaurantId: string;
  items: Array<{ dishId: string; quantity: number; unitPrice: number }>;
  total: number;
  deliveryAddress: string;
}): string {
  const sortedItems = [...payload.items]
    .sort((a, b) => a.dishId.localeCompare(b.dishId))
    .map((item) => ({
      dishId: item.dishId,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
    }));

  const canonical = JSON.stringify({
    u: payload.userId,
    r: payload.restaurantId,
    i: sortedItems,
    t: payload.total,
    a: payload.deliveryAddress.trim().toLowerCase(),
  });
  return sha256Hex(canonical);
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}
