import path from "node:path";
import fs from "node:fs";
import { Pool, type PoolClient } from "pg";
import { PGlite } from "@electric-sql/pglite";

export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface DbClient {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<QueryResult<T>>;
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT,
    is_eval BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS profiles (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT 'Twiggy User',
    city TEXT NOT NULL DEFAULT 'Bengaluru',
    address TEXT,
    lat DOUBLE PRECISION,
    lng DOUBLE PRECISION,
    diet TEXT NOT NULL DEFAULT 'veg',
    allergens JSONB NOT NULL DEFAULT '[]'::jsonb,
    default_budget INTEGER NOT NULL DEFAULT 500,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS restaurants (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    city TEXT NOT NULL,
    cuisine TEXT NOT NULL,
    description TEXT NOT NULL,
    lat DOUBLE PRECISION NOT NULL,
    lng DOUBLE PRECISION NOT NULL,
    rating DOUBLE PRECISION NOT NULL,
    open_hours TEXT NOT NULL,
    is_open BOOLEAN NOT NULL,
    price_band INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(LOWER(city))`,
  `CREATE TABLE IF NOT EXISTS dishes (
    id TEXT PRIMARY KEY,
    restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    veg_type TEXT NOT NULL,
    jain_friendly BOOLEAN NOT NULL,
    spice_level INTEGER NOT NULL,
    allergens JSONB NOT NULL DEFAULT '[]'::jsonb,
    price INTEGER NOT NULL,
    prep_minutes INTEGER NOT NULL,
    rating DOUBLE PRECISION NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_dishes_restaurant_id ON dishes(restaurant_id)`,
  `CREATE TABLE IF NOT EXISTS carts (
    id TEXT PRIMARY KEY,
    user_id TEXT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    restaurant_id TEXT REFERENCES restaurants(id) ON DELETE SET NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS cart_items (
    cart_id TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
    dish_id TEXT NOT NULL REFERENCES dishes(id) ON DELETE CASCADE,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    price_snapshot INTEGER NOT NULL,
    PRIMARY KEY (cart_id, dish_id)
  )`,
  `CREATE TABLE IF NOT EXISTS order_confirmations (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cart_id TEXT NOT NULL,
    cart_digest TEXT NOT NULL,
    total INTEGER NOT NULL,
    requires_high_value_ack BOOLEAN NOT NULL DEFAULT FALSE,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_confirmations_user_id ON order_confirmations(user_id)`,
  `CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
    restaurant_name TEXT NOT NULL,
    status TEXT NOT NULL,
    items_json JSONB NOT NULL,
    subtotal INTEGER NOT NULL,
    delivery_fee INTEGER NOT NULL,
    taxes INTEGER NOT NULL,
    total INTEGER NOT NULL,
    delivery_address TEXT NOT NULL,
    eta_minutes INTEGER NOT NULL,
    eta_mode TEXT NOT NULL,
    manual_stage_offset INTEGER NOT NULL DEFAULT 0,
    placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cancelled_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders(user_id)`,
  `CREATE TABLE IF NOT EXISTS order_events (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    source TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_events(order_id)`,
];

type Backend =
  | { kind: "pg"; pool: Pool }
  | { kind: "pglite"; pglite: PGlite };

const globalForDb = globalThis as unknown as {
  __twiggyDbBackend?: Backend;
  __twiggyDbReady?: Promise<Backend>;
};

export function getDbMode(): "postgres" | "pglite" {
  return process.env.DATABASE_URL?.trim() ? "postgres" : "pglite";
}

function createBackend(): Backend {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) {
    const isLocal = databaseUrl.includes("localhost") || databaseUrl.includes("127.0.0.1");
    const pool = new Pool({
      connectionString: databaseUrl,
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
      max: 10,
    });
    return { kind: "pg", pool };
  }

  if (process.env.TWIGGY_DB_MEMORY === "1") {
    return { kind: "pglite", pglite: new PGlite() };
  }

  // On read-only serverless runtimes (e.g. Vercel before DATABASE_URL is connected),
  // fall back to /tmp so health checks and quick previews don't crash with EROFS.
  // Production MUST set DATABASE_URL (free Neon/Supabase Postgres) for cross-instance persistence.
  const baseDir = process.env.VERCEL ? "/tmp" : path.join(process.cwd(), ".data");
  const dataDir = path.join(baseDir, "pglite");
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    return { kind: "pglite", pglite: new PGlite(dataDir) };
  } catch {
    return { kind: "pglite", pglite: new PGlite() };
  }
}

async function rawQuery<T>(
  backend: Backend,
  text: string,
  params: unknown[] = []
): Promise<QueryResult<T>> {
  if (backend.kind === "pg") {
    const res = await backend.pool.query(text, params);
    return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
  }
  const res = await backend.pglite.query<T>(text, params);
  return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
}

async function ensureReady(): Promise<Backend> {
  if (!globalForDb.__twiggyDbReady) {
    globalForDb.__twiggyDbReady = (async () => {
      const backend = globalForDb.__twiggyDbBackend ?? createBackend();
      globalForDb.__twiggyDbBackend = backend;

      if (backend.kind === "pglite") {
        await backend.pglite.waitReady;
      }

      for (const stmt of SCHEMA_STATEMENTS) {
        await rawQuery(backend, stmt);
      }

      // Auto-seed once if catalogue is empty (makes fresh deploys zero-friction).
      const countRes = await rawQuery<{ count: string | number }>(
        backend,
        "SELECT COUNT(*)::int AS count FROM restaurants"
      );
      const count = Number(countRes.rows[0]?.count ?? 0);
      if (count < 120) {
        const { seedCatalogueWithClient } = await import("./seed");
        const client: DbClient = {
          query: <T>(t: string, p?: unknown[]) => rawQuery<T>(backend, t, p),
        };
        await seedCatalogueWithClient(client);
      }

      return backend;
    })().catch((err) => {
      globalForDb.__twiggyDbReady = undefined;
      throw err;
    });
  }
  return globalForDb.__twiggyDbReady;
}

export async function dbQuery<T = Record<string, unknown>>(
  text: string,
  params: unknown[] = []
): Promise<QueryResult<T>> {
  const backend = await ensureReady();
  return rawQuery<T>(backend, text, params);
}

export async function withTransaction<R>(
  fn: (client: DbClient) => Promise<R>
): Promise<R> {
  const backend = await ensureReady();
  if (backend.kind === "pg") {
    const client: PoolClient = await backend.pool.connect();
    try {
      await client.query("BEGIN");
      const wrapped: DbClient = {
        query: async <T>(text: string, params: unknown[] = []) => {
          const res = await client.query(text, params);
          return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
        },
      };
      const result = await fn(wrapped);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  return backend.pglite.transaction(async (tx) => {
    const wrapped: DbClient = {
      query: async <T>(text: string, params: unknown[] = []) => {
        const res = await tx.query<T>(text, params);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      },
    };
    return fn(wrapped);
  });
}

export async function resetDbCacheForTests(): Promise<void> {
  if (globalForDb.__twiggyDbBackend) {
    if (globalForDb.__twiggyDbBackend.kind === "pg") {
      await globalForDb.__twiggyDbBackend.pool.end();
    } else {
      await globalForDb.__twiggyDbBackend.pglite.close();
    }
  }
  globalForDb.__twiggyDbBackend = undefined;
  globalForDb.__twiggyDbReady = undefined;
}
