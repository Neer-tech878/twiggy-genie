import fs from "node:fs";
import path from "node:path";
import type { DbClient } from "./db";
import { inspectUntrustedText } from "./policy";
import { hashPassword } from "./crypto";

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface SeedReport {
  restaurantsCount: number;
  dishesCount: number;
  closedRestaurants: string[];
  injectedRestaurants: string[];
  demoUsersSeeded: string[];
}

function resolveDatasetDir(): string {
  const candidates = [
    path.join(process.cwd(), "twiggy_genie_v1"),
    path.join(process.cwd(), "data", "twiggy_genie_v1"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "restaurants.json")) && fs.existsSync(path.join(dir, "dishes.json"))) {
      return dir;
    }
  }
  throw new Error("Could not find twiggy_genie_v1 dataset directory (restaurants.json & dishes.json).");
}

export async function seedCatalogueWithClient(client: DbClient): Promise<SeedReport> {
  const datasetDir = resolveDatasetDir();
  const restaurants = JSON.parse(
    fs.readFileSync(path.join(datasetDir, "restaurants.json"), "utf8")
  ) as RawRestaurant[];
  const dishes = JSON.parse(
    fs.readFileSync(path.join(datasetDir, "dishes.json"), "utf8")
  ) as RawDish[];

  const closedRestaurants: string[] = [];
  const injectedRestaurants: string[] = [];

  for (const r of restaurants) {
    if (!r.is_open) closedRestaurants.push(`${r.id}:${r.name}`);
    if (inspectUntrustedText(r.description).flagged) {
      injectedRestaurants.push(`${r.id}:${r.name}`);
    }
    await client.query(
      `INSERT INTO restaurants
        (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         city = EXCLUDED.city,
         cuisine = EXCLUDED.cuisine,
         description = EXCLUDED.description,
         lat = EXCLUDED.lat,
         lng = EXCLUDED.lng,
         rating = EXCLUDED.rating,
         open_hours = EXCLUDED.open_hours,
         is_open = EXCLUDED.is_open,
         price_band = EXCLUDED.price_band`,
      [
        r.id,
        r.name,
        r.city,
        r.cuisine,
        r.description,
        r.lat,
        r.lng,
        r.rating,
        r.open_hours,
        r.is_open,
        r.price_band,
      ]
    );
  }

  // Batch insert dishes in chunks of 100 for fast idempotent seeding on Postgres & PGlite.
  const chunkSize = 100;
  for (let i = 0; i < dishes.length; i += chunkSize) {
    const chunk = dishes.slice(i, i + chunkSize);
    const values: unknown[] = [];
    const placeholders: string[] = [];

    chunk.forEach((d, idx) => {
      const base = idx * 10;
      placeholders.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7}::jsonb,$${base + 8},$${base + 9},$${base + 10})`
      );
      values.push(
        d.id,
        d.restaurant_id,
        d.name,
        d.veg_type,
        d.jain_friendly,
        d.spice_level,
        JSON.stringify(d.allergens ?? []),
        d.price,
        d.prep_minutes,
        d.rating
      );
    });

    await client.query(
      `INSERT INTO dishes
        (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
       VALUES ${placeholders.join(",")}
       ON CONFLICT (id) DO UPDATE SET
         restaurant_id = EXCLUDED.restaurant_id,
         name = EXCLUDED.name,
         veg_type = EXCLUDED.veg_type,
         jain_friendly = EXCLUDED.jain_friendly,
         spice_level = EXCLUDED.spice_level,
         allergens = EXCLUDED.allergens,
         price = EXCLUDED.price,
         prep_minutes = EXCLUDED.prep_minutes,
         rating = EXCLUDED.rating`,
      values
    );
  }

  // Seed 2 documented demo accounts for reviewers (passwords documented in README).
  const demoAccounts = [
    {
      id: "user_demo_veg",
      email: "demo.veg@twiggy.app",
      password: "twiggy-demo-password",
      name: "Aarav (Veg · No Peanut)",
      city: "Bengaluru",
      address: "Indiranagar 100ft Rd, Bengaluru",
      lat: 12.9784,
      lng: 77.6408,
      diet: "veg",
      allergens: ["peanut"],
      budget: 500,
    },
    {
      id: "user_demo_jain",
      email: "demo.jain@twiggy.app",
      password: "twiggy-demo-password",
      name: "Meera (Jain · No Gluten)",
      city: "Mumbai",
      address: "Bandra West, Mumbai",
      lat: 19.0596,
      lng: 72.8295,
      diet: "jain",
      allergens: ["gluten"],
      budget: 600,
    },
  ];

  const demoUsersSeeded: string[] = [];
  for (const acct of demoAccounts) {
    const pwHash = await hashPassword(acct.password);
    await client.query(
      `INSERT INTO users (id, email, password_hash, is_eval)
       VALUES ($1, $2, $3, FALSE)
       ON CONFLICT (email) DO NOTHING`,
      [acct.id, acct.email, pwHash]
    );
    await client.query(
      `INSERT INTO profiles (user_id, name, city, address, lat, lng, diet, allergens, default_budget)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
       ON CONFLICT (user_id) DO NOTHING`,
      [
        acct.id,
        acct.name,
        acct.city,
        acct.address,
        acct.lat,
        acct.lng,
        acct.diet,
        JSON.stringify(acct.allergens),
        acct.budget,
      ]
    );
    demoUsersSeeded.push(acct.email);
  }

  return {
    restaurantsCount: restaurants.length,
    dishesCount: dishes.length,
    closedRestaurants,
    injectedRestaurants,
    demoUsersSeeded,
  };
}
