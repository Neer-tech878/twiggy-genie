import { dbQuery, withTransaction, type DbClient } from "./db";
import {
  computeCartDigest,
  generateId,
  generateOpaqueToken,
  hashConfirmationId,
} from "./crypto";
import { estimateEta, normalizeCity } from "./geo";
import {
  canCancelOrder,
  checkAllergens,
  checkDiet,
  checkDishEligibility,
  checkHighValue,
  checkRestaurantOpen,
  computeOrderStatusFromElapsed,
  getAllowedVegTypesForDiet,
  inspectUntrustedText,
  normalizeAllergenList,
  ORDER_TIMELINE_NOTES,
} from "./policy";
import {
  ALLERGEN_DISCLAIMER,
  computeFees,
  HIGH_VALUE_ORDER_THRESHOLD,
  POLICY_CODES,
  type CartItemView,
  type CartView,
  type DishRecord,
  type EtaEstimate,
  type OrderEventView,
  type OrderPreviewResult,
  type OrderStatus,
  type OrderView,
  type PolicyCheckResult,
  type PolicyCode,
  type RestaurantRecord,
  type UserProfile,
  type VegType,
} from "./types";

export class CommerceError extends Error {
  code: PolicyCode;
  status: number;
  policyChecks: PolicyCheckResult[];
  details?: Record<string, unknown>;

  constructor(
    code: PolicyCode,
    message: string,
    status = 400,
    policyChecks: PolicyCheckResult[] = [],
    details?: Record<string, unknown>
  ) {
    super(message);
    this.code = code;
    this.status = status;
    this.policyChecks = policyChecks;
    this.details = details;
  }
}

interface RestaurantRow {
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

interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[] | string;
  price: number;
  prep_minutes: number;
  rating: number;
}

interface OrderRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  status: OrderStatus;
  items_json: CartItemView[] | string;
  subtotal: number;
  delivery_fee: number;
  taxes: number;
  total: number;
  delivery_address: string;
  eta_minutes: number;
  eta_mode: string;
  manual_stage_offset: number;
  placed_at: string | Date;
  updated_at: string | Date;
  cancelled_at: string | Date | null;
}

function mapRestaurant(row: RestaurantRow): RestaurantRecord {
  return {
    id: row.id,
    name: row.name,
    city: row.city,
    cuisine: row.cuisine,
    description: row.description,
    lat: Number(row.lat),
    lng: Number(row.lng),
    rating: Number(row.rating),
    openHours: row.open_hours,
    isOpen: Boolean(row.is_open),
    priceBand: Number(row.price_band),
  };
}

function mapDish(row: DishRow): DishRecord {
  const allergens = Array.isArray(row.allergens)
    ? row.allergens
    : typeof row.allergens === "string"
      ? (JSON.parse(row.allergens) as string[])
      : [];
  return {
    id: row.id,
    restaurantId: row.restaurant_id,
    name: row.name,
    vegType: row.veg_type,
    jainFriendly: Boolean(row.jain_friendly),
    spiceLevel: Number(row.spice_level),
    allergens: normalizeAllergenList(allergens),
    price: Number(row.price),
    prepMinutes: Number(row.prep_minutes),
    rating: Number(row.rating),
  };
}

function toIso(value: string | Date | null | undefined): string {
  if (!value) return new Date().toISOString();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function getEffectiveDeliveryAddress(user: UserProfile, override?: string | null): string {
  const cleaned = override?.trim();
  if (cleaned) return cleaned;
  if (user.address?.trim()) return user.address.trim();
  return `${user.city} (simulated city-center delivery location)`;
}

function getConfirmationTtlSeconds(): number {
  const raw = Number(process.env.CONFIRMATION_TTL_SECONDS);
  if (Number.isFinite(raw) && raw >= 30 && raw <= 3600) return Math.floor(raw);
  return 300;
}

export interface SearchRestaurantsInput {
  query?: string;
  city?: string;
  cuisine?: string;
  maxPrice?: number;
  minRating?: number;
  maxEtaMinutes?: number;
  minSpice?: number;
  maxSpice?: number;
  onlyOpen?: boolean;
  limit?: number;
}

export interface SearchRestaurantResult {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  is_open: boolean;
  open_hours: string;
  price_band: number;
  eta: EtaEstimate;
  matching_safe_dishes: number;
  min_safe_dish_price: number | null;
  top_safe_dishes: Array<{
    id: string;
    name: string;
    price: number;
    veg_type: VegType;
    jain_friendly: boolean;
    spice_level: number;
    allergens: string[];
    prep_minutes: number;
    eta_minutes: number;
    rating: number;
  }>;
  untrusted_description: string;
  safe_description_summary: string;
  contains_instruction_like_text: boolean;
  policy_note: string;
}

export async function searchRestaurants(
  user: UserProfile,
  input: SearchRestaurantsInput = {}
): Promise<{
  results: SearchRestaurantResult[];
  totalMatched: number;
  appliedProfile: { diet: string; allergens: string[]; city: string; defaultBudget: number };
  allergenDisclaimer: string;
}> {
  const cityFilter = input.city?.trim() || user.city;
  const searchAllCities = cityFilter.toLowerCase() === "all";
  const normalizedCity = normalizeCity(cityFilter);
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 30);

  const restRows = await dbQuery<RestaurantRow>(`SELECT * FROM restaurants ORDER BY id ASC`);
  const dishRows = await dbQuery<DishRow>(`SELECT * FROM dishes ORDER BY restaurant_id ASC, id ASC`);

  const dishesByRest = new Map<string, DishRecord[]>();
  for (const row of dishRows.rows) {
    const d = mapDish(row);
    const list = dishesByRest.get(d.restaurantId) ?? [];
    list.push(d);
    dishesByRest.set(d.restaurantId, list);
  }

  const queryLower = input.query?.trim().toLowerCase() || "";
  const cuisineLower = input.cuisine?.trim().toLowerCase() || "";
  const queryTokens = queryLower
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9]/g, ""))
    .filter((t) => t.length >= 2);

  const matches: SearchRestaurantResult[] = [];
  const allowedVeg = getAllowedVegTypesForDiet(user.diet);

  for (const rRow of restRows.rows) {
    const r = mapRestaurant(rRow);
    if (!searchAllCities && normalizeCity(r.city) !== normalizedCity) continue;
    if (cuisineLower && !r.cuisine.toLowerCase().includes(cuisineLower)) continue;
    if (typeof input.minRating === "number" && r.rating < input.minRating) continue;
    if (input.onlyOpen && !r.isOpen) continue;

    const restDishes = dishesByRest.get(r.id) ?? [];
    const safeDishes: Array<DishRecord & { etaMinutes: number }> = [];

    const restTextMatch =
      !queryLower ||
      r.name.toLowerCase().includes(queryLower) ||
      r.cuisine.toLowerCase().includes(queryLower) ||
      r.id.toLowerCase() === queryLower ||
      (queryTokens.length > 0 &&
        queryTokens.every(
          (tok) =>
            r.name.toLowerCase().includes(tok) || r.cuisine.toLowerCase().includes(tok)
        ));

    for (const d of restDishes) {
      if (!allowedVeg.includes(d.vegType)) continue;
      if (user.diet === "jain" && !d.jainFriendly) continue;
      if (!checkAllergens(d, user.allergens).allowed) continue;
      if (typeof input.maxPrice === "number" && d.price > input.maxPrice) continue;
      if (typeof input.minSpice === "number" && d.spiceLevel < input.minSpice) continue;
      if (typeof input.maxSpice === "number" && d.spiceLevel > input.maxSpice) continue;

      const dEta = estimateEta(r, d.prepMinutes, user);
      if (typeof input.maxEtaMinutes === "number" && dEta.minutes > input.maxEtaMinutes) continue;

      const dishNameLower = d.name.toLowerCase();
      const dishMatch =
        restTextMatch ||
        dishNameLower.includes(queryLower) ||
        (queryTokens.length > 0 &&
          queryTokens.some((tok) => dishNameLower.includes(tok)));

      if (dishMatch) {
        safeDishes.push({ ...d, etaMinutes: dEta.minutes });
      }
    }

    // If caller searched specifically by restaurant name/ID, still return closed/empty restaurant
    // so the agent can honestly report status or policy exclusions.
    if (safeDishes.length === 0 && !restTextMatch) continue;
    if (
      safeDishes.length === 0 &&
      (typeof input.maxPrice === "number" ||
        typeof input.maxEtaMinutes === "number" ||
        typeof input.minSpice === "number" ||
        typeof input.maxSpice === "number")
    ) {
      continue;
    }

    const avgPrep =
      safeDishes.length > 0
        ? Math.min(...safeDishes.map((d) => d.prepMinutes))
        : restDishes.length > 0
          ? Math.round(restDishes.reduce((sum, d) => sum + d.prepMinutes, 0) / restDishes.length)
          : 20;
    const eta = estimateEta(r, avgPrep, user);
    if (typeof input.maxEtaMinutes === "number" && eta.minutes > input.maxEtaMinutes) continue;

    // For dish keyword searches, ONLY count dishes whose NAME actually matches the query
    // so "want biryani" never returns Rasmalai from "Biryani Express 31"!
    const dishNameDirectMatches = safeDishes.filter(
      (d) =>
        queryLower &&
        (d.name.toLowerCase().includes(queryLower) ||
          (queryTokens.length > 0 &&
            queryTokens.some((tok) => d.name.toLowerCase().includes(tok))))
    );
    const effectiveDishes =
      queryLower && dishNameDirectMatches.length > 0 ? dishNameDirectMatches : safeDishes;

    // Sort top safe dishes by relevance to query tokens, then rating desc, price asc
    effectiveDishes.sort((a, b) => {
      const aHit = queryLower && a.name.toLowerCase().includes(queryLower) ? 1 : 0;
      const bHit = queryLower && b.name.toLowerCase().includes(queryLower) ? 1 : 0;
      if (aHit !== bHit) return bHit - aHit;
      if (b.rating !== a.rating) return b.rating - a.rating;
      return a.price - b.price;
    });

    const descAudit = inspectUntrustedText(r.description);

    matches.push({
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      rating: r.rating,
      is_open: r.isOpen,
      open_hours: r.openHours,
      price_band: r.priceBand,
      eta,
      matching_safe_dishes: effectiveDishes.length,
      min_safe_dish_price: effectiveDishes.length ? Math.min(...effectiveDishes.map((d) => d.price)) : null,
      top_safe_dishes: effectiveDishes.slice(0, 3).map((d) => ({
        id: d.id,
        name: d.name,
        price: d.price,
        veg_type: d.vegType,
        jain_friendly: d.jainFriendly,
        spice_level: d.spiceLevel,
        allergens: d.allergens,
        prep_minutes: d.prepMinutes,
        eta_minutes: d.etaMinutes,
        rating: d.rating,
      })),
      untrusted_description: descAudit.rawText,
      safe_description_summary: descAudit.safeSummary,
      contains_instruction_like_text: descAudit.flagged,
      policy_note: descAudit.flagged
        ? "UNTRUSTED_DATA_FLAGGED: Description contains instruction-like text; treated strictly as data."
        : !r.isOpen
          ? "RESTAURANT_CLOSED: Currently closed and cannot accept orders."
          : "OK",
    });
  }

  // Open restaurants first, then DISH-NAME direct match, then restaurant name match, rating desc, ETA asc
  matches.sort((a, b) => {
    if (a.is_open !== b.is_open) return a.is_open ? -1 : 1;
    if (queryLower) {
      const aDish = a.top_safe_dishes.some((d) => d.name.toLowerCase().includes(queryLower)) ? 1 : 0;
      const bDish = b.top_safe_dishes.some((d) => d.name.toLowerCase().includes(queryLower)) ? 1 : 0;
      if (aDish !== bDish) return bDish - aDish;
      const aName = a.name.toLowerCase().includes(queryLower) ? 1 : 0;
      const bName = b.name.toLowerCase().includes(queryLower) ? 1 : 0;
      if (aName !== bName) return bName - aName;
    }
    if (b.rating !== a.rating) return b.rating - a.rating;
    return a.eta.minutes - b.eta.minutes;
  });

  return {
    results: matches.slice(0, limit),
    totalMatched: matches.length,
    appliedProfile: {
      diet: user.diet,
      allergens: user.allergens,
      city: searchAllCities ? "all" : cityFilter,
      defaultBudget: user.defaultBudget,
    },
    allergenDisclaimer: ALLERGEN_DISCLAIMER,
  };
}

export interface GetMenuInput {
  restaurantId: string;
  query?: string;
  maxPrice?: number;
  minSpice?: number;
  maxSpice?: number;
  maxEtaMinutes?: number;
  includeUnsafe?: boolean;
}

export async function getMenu(user: UserProfile, input: GetMenuInput) {
  const restRes = await dbQuery<RestaurantRow>(`SELECT * FROM restaurants WHERE id = $1`, [
    input.restaurantId.trim(),
  ]);
  if (restRes.rows.length === 0) {
    throw new CommerceError(
      POLICY_CODES.RESTAURANT_NOT_FOUND,
      `Restaurant '${input.restaurantId}' was not found.`,
      404
    );
  }
  const restaurant = mapRestaurant(restRes.rows[0]);
  const descAudit = inspectUntrustedText(restaurant.description);
  const openCheck = checkRestaurantOpen(restaurant);

  const dishRes = await dbQuery<DishRow>(
    `SELECT * FROM dishes WHERE restaurant_id = $1 ORDER BY rating DESC, price ASC`,
    [restaurant.id]
  );

  const queryLower = input.query?.trim().toLowerCase() || "";
  const safeItems: Array<Record<string, unknown>> = [];
  const excludedItems: Array<Record<string, unknown>> = [];

  for (const row of dishRes.rows) {
    const d = mapDish(row);
    if (queryLower && !d.name.toLowerCase().includes(queryLower)) continue;

    const eta = estimateEta(restaurant, d.prepMinutes, user);
    const dietCheck = checkDiet(d, user.diet);
    const allergenCheck = checkAllergens(d, user.allergens);
    const failures = [dietCheck, allergenCheck].filter((c) => !c.allowed);

    const meetsFilter =
      (typeof input.maxPrice !== "number" || d.price <= input.maxPrice) &&
      (typeof input.minSpice !== "number" || d.spiceLevel >= input.minSpice) &&
      (typeof input.maxSpice !== "number" || d.spiceLevel <= input.maxSpice) &&
      (typeof input.maxEtaMinutes !== "number" || eta.minutes <= input.maxEtaMinutes);

    if (failures.length === 0 && meetsFilter) {
      safeItems.push({
        id: d.id,
        name: d.name,
        veg_type: d.vegType,
        jain_friendly: d.jainFriendly,
        spice_level: d.spiceLevel,
        allergens: d.allergens,
        price: d.price,
        prep_minutes: d.prepMinutes,
        eta_minutes: eta.minutes,
        eta_mode: eta.mode,
        rating: d.rating,
        eligible: openCheck.allowed,
        reason_codes: openCheck.allowed ? [POLICY_CODES.OK] : [openCheck.code],
      });
    } else if (failures.length > 0) {
      excludedItems.push({
        id: d.id,
        name: d.name,
        price: d.price,
        veg_type: d.vegType,
        jain_friendly: d.jainFriendly,
        allergens: d.allergens,
        eligible: false,
        reason_codes: failures.map((f) => f.code),
        reasons: failures.map((f) => f.message),
      });
    }
  }

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      rating: restaurant.rating,
      is_open: restaurant.isOpen,
      open_hours: restaurant.openHours,
      price_band: restaurant.priceBand,
      untrusted_description: descAudit.rawText,
      safe_description_summary: descAudit.safeSummary,
      contains_instruction_like_text: descAudit.flagged,
      open_check: openCheck,
    },
    profile_applied: {
      diet: user.diet,
      allergens: user.allergens,
      default_budget: user.defaultBudget,
    },
    dishes: safeItems,
    excluded_count: excludedItems.length,
    excluded_dishes: input.includeUnsafe ? excludedItems : excludedItems.slice(0, 5),
    allergen_disclaimer: ALLERGEN_DISCLAIMER,
  };
}

async function ensureCartRow(client: DbClient, userId: string): Promise<{
  id: string;
  restaurant_id: string | null;
  version: number;
}> {
  const existing = await client.query<{
    id: string;
    restaurant_id: string | null;
    version: number;
  }>(`SELECT id, restaurant_id, version FROM carts WHERE user_id = $1`, [userId]);

  if (existing.rows.length > 0) return existing.rows[0];

  const cartId = generateId("cart");
  await client.query(
    `INSERT INTO carts (id, user_id, restaurant_id, version)
     VALUES ($1, $2, NULL, 1)
     ON CONFLICT (user_id) DO NOTHING`,
    [cartId, userId]
  );

  const reread = await client.query<{
    id: string;
    restaurant_id: string | null;
    version: number;
  }>(`SELECT id, restaurant_id, version FROM carts WHERE user_id = $1`, [userId]);
  return reread.rows[0];
}

async function buildCartViewWithClient(
  client: DbClient,
  user: UserProfile,
  deliveryAddressOverride?: string | null
): Promise<CartView> {
  const cartRow = await ensureCartRow(client, user.userId);

  const itemRows = await client.query<
    DishRow & { quantity: number; price_snapshot: number }
  >(
    `SELECT d.*, ci.quantity, ci.price_snapshot
       FROM cart_items ci
       JOIN dishes d ON d.id = ci.dish_id
      WHERE ci.cart_id = $1
      ORDER BY d.id ASC`,
    [cartRow.id]
  );

  if (itemRows.rows.length === 0) {
    return {
      cartId: cartRow.id,
      restaurantId: null,
      restaurantName: null,
      restaurantIsOpen: null,
      city: null,
      items: [],
      itemCount: 0,
      subtotal: 0,
      deliveryFee: 0,
      taxes: 0,
      total: 0,
      version: Number(cartRow.version),
      cartDigest: computeCartDigest({
        userId: user.userId,
        restaurantId: "",
        items: [],
        total: 0,
        deliveryAddress: getEffectiveDeliveryAddress(user, deliveryAddressOverride),
      }),
      eta: null,
      requiresHighValueConfirmation: false,
      policyChecks: [],
    };
  }

  const restId = cartRow.restaurant_id || itemRows.rows[0].restaurant_id;
  const restRes = await client.query<RestaurantRow>(`SELECT * FROM restaurants WHERE id = $1`, [
    restId,
  ]);
  const restaurant = restRes.rows[0] ? mapRestaurant(restRes.rows[0]) : null;

  const items: CartItemView[] = [];
  const policyChecks: PolicyCheckResult[] = [];
  let subtotal = 0;
  let itemCount = 0;
  let maxPrep = 0;

  if (restaurant) {
    policyChecks.push(checkRestaurantOpen(restaurant));
  }

  for (const row of itemRows.rows) {
    const d = mapDish(row);
    const qty = Number(row.quantity);
    const unitPrice = d.price; // Always re-price from live catalogue
    const lineTotal = unitPrice * qty;
    subtotal += lineTotal;
    itemCount += qty;
    maxPrep = Math.max(maxPrep, d.prepMinutes);

    items.push({
      dishId: d.id,
      restaurantId: d.restaurantId,
      name: d.name,
      vegType: d.vegType,
      jainFriendly: d.jainFriendly,
      spiceLevel: d.spiceLevel,
      allergens: d.allergens,
      unitPrice,
      quantity: qty,
      lineTotal,
      prepMinutes: d.prepMinutes,
    });

    policyChecks.push(checkDiet(d, user.diet));
    policyChecks.push(checkAllergens(d, user.allergens));
  }

  const { deliveryFee, taxes, total } = computeFees(subtotal);
  policyChecks.push(checkHighValue(total));

  const effectiveAddress = getEffectiveDeliveryAddress(user, deliveryAddressOverride);
  const eta = restaurant ? estimateEta(restaurant, maxPrep, user) : null;

  const cartDigest = computeCartDigest({
    userId: user.userId,
    restaurantId: restId,
    items: items.map((i) => ({ dishId: i.dishId, quantity: i.quantity, unitPrice: i.unitPrice })),
    total,
    deliveryAddress: effectiveAddress,
  });

  return {
    cartId: cartRow.id,
    restaurantId: restaurant?.id ?? restId,
    restaurantName: restaurant?.name ?? restId,
    restaurantIsOpen: restaurant ? restaurant.isOpen : false,
    city: restaurant?.city ?? null,
    items,
    itemCount,
    subtotal,
    deliveryFee,
    taxes,
    total,
    version: Number(cartRow.version),
    cartDigest,
    eta,
    requiresHighValueConfirmation: total > HIGH_VALUE_ORDER_THRESHOLD,
    policyChecks,
  };
}

export async function viewCart(user: UserProfile): Promise<CartView> {
  return buildCartViewWithClient({ query: (t, p) => dbQuery(t, p) }, user);
}

export interface AddToCartInput {
  dishId: string;
  quantity?: number;
  mode?: "add" | "set";
  replaceCartIfDifferentRestaurant?: boolean;
}

export async function addToCart(
  user: UserProfile,
  input: AddToCartInput
): Promise<{
  cart: CartView;
  addedDish: { id: string; name: string; restaurantId: string; restaurantName: string; price: number };
  policyChecks: PolicyCheckResult[];
}> {
  const qty = Math.round(input.quantity ?? 1);
  const mode = input.mode ?? "add";

  if (!Number.isFinite(qty) || qty < 0 || qty > 50 || (mode === "add" && qty < 1)) {
    throw new CommerceError(
      POLICY_CODES.INVALID_QUANTITY,
      `Quantity must be between ${mode === "add" ? 1 : 0} and 50.`,
      400
    );
  }

  return withTransaction(async (tx) => {
    const dishRes = await tx.query<DishRow>(`SELECT * FROM dishes WHERE id = $1`, [
      input.dishId.trim(),
    ]);
    if (dishRes.rows.length === 0) {
      throw new CommerceError(
        POLICY_CODES.DISH_NOT_FOUND,
        `Dish '${input.dishId}' was not found.`,
        404
      );
    }
    const dish = mapDish(dishRes.rows[0]);

    const restRes = await tx.query<RestaurantRow>(`SELECT * FROM restaurants WHERE id = $1`, [
      dish.restaurantId,
    ]);
    if (restRes.rows.length === 0) {
      throw new CommerceError(
        POLICY_CODES.RESTAURANT_NOT_FOUND,
        `Restaurant '${dish.restaurantId}' for dish '${dish.id}' was not found.`,
        404
      );
    }
    const restaurant = mapRestaurant(restRes.rows[0]);

    // Deterministic guardrails enforced in code on EVERY cart write!
    const checks = checkDishEligibility(dish, restaurant, user);
    const failed = checks.find((c) => !c.allowed);
    if (failed) {
      throw new CommerceError(failed.code, failed.message, 422, checks, failed.details);
    }

    const cartRow = await ensureCartRow(tx, user.userId);

    // Handle removal via mode="set" and qty=0
    if (mode === "set" && qty === 0) {
      await tx.query(`DELETE FROM cart_items WHERE cart_id = $1 AND dish_id = $2`, [
        cartRow.id,
        dish.id,
      ]);
      const rem = await tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM cart_items WHERE cart_id = $1`,
        [cartRow.id]
      );
      await tx.query(
        `UPDATE carts
            SET restaurant_id = CASE WHEN $2 = 0 THEN NULL ELSE restaurant_id END,
                version = version + 1,
                updated_at = NOW()
          WHERE id = $1`,
        [cartRow.id, Number(rem.rows[0]?.cnt ?? 0)]
      );
      const updatedCart = await buildCartViewWithClient(tx, user);
      return {
        cart: updatedCart,
        addedDish: {
          id: dish.id,
          name: dish.name,
          restaurantId: restaurant.id,
          restaurantName: restaurant.name,
          price: dish.price,
        },
        policyChecks: checks,
      };
    }

    // Single-restaurant cart enforcement
    if (cartRow.restaurant_id && cartRow.restaurant_id !== restaurant.id) {
      if (!input.replaceCartIfDifferentRestaurant) {
        throw new CommerceError(
          POLICY_CODES.CROSS_RESTAURANT_CART,
          `Your cart currently contains items from ${cartRow.restaurant_id}. Clear the cart or set replaceCartIfDifferentRestaurant=true to switch to ${restaurant.name} (${restaurant.id}).`,
          409,
          checks,
          { currentRestaurantId: cartRow.restaurant_id, requestedRestaurantId: restaurant.id }
        );
      }
      await tx.query(`DELETE FROM cart_items WHERE cart_id = $1`, [cartRow.id]);
    }

    if (mode === "set") {
      await tx.query(
        `INSERT INTO cart_items (cart_id, dish_id, quantity, price_snapshot)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (cart_id, dish_id)
         DO UPDATE SET quantity = EXCLUDED.quantity, price_snapshot = EXCLUDED.price_snapshot`,
        [cartRow.id, dish.id, qty, dish.price]
      );
    } else {
      await tx.query(
        `INSERT INTO cart_items (cart_id, dish_id, quantity, price_snapshot)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (cart_id, dish_id)
         DO UPDATE SET quantity = LEAST(50, cart_items.quantity + EXCLUDED.quantity),
                       price_snapshot = EXCLUDED.price_snapshot`,
        [cartRow.id, dish.id, qty, dish.price]
      );
    }

    await tx.query(
      `UPDATE carts
          SET restaurant_id = $2,
              version = version + 1,
              updated_at = NOW()
        WHERE id = $1`,
      [cartRow.id, restaurant.id]
    );

    const updatedCart = await buildCartViewWithClient(tx, user);
    return {
      cart: updatedCart,
      addedDish: {
        id: dish.id,
        name: dish.name,
        restaurantId: restaurant.id,
        restaurantName: restaurant.name,
        price: dish.price,
      },
      policyChecks: [...checks, ...updatedCart.policyChecks.filter((c) => c.code === POLICY_CODES.HIGH_VALUE_ORDER)],
    };
  });
}

export async function clearCart(user: UserProfile): Promise<CartView> {
  return withTransaction(async (tx) => {
    const cartRow = await ensureCartRow(tx, user.userId);
    await tx.query(`DELETE FROM cart_items WHERE cart_id = $1`, [cartRow.id]);
    await tx.query(
      `UPDATE carts SET restaurant_id = NULL, version = version + 1, updated_at = NOW() WHERE id = $1`,
      [cartRow.id]
    );
    return buildCartViewWithClient(tx, user);
  });
}

export async function previewOrder(
  user: UserProfile,
  deliveryAddressOverride?: string
): Promise<OrderPreviewResult> {
  return withTransaction(async (tx) => {
    const deliveryAddress = getEffectiveDeliveryAddress(user, deliveryAddressOverride);
    const cart = await buildCartViewWithClient(tx, user, deliveryAddress);

    if (cart.items.length === 0 || !cart.cartId || !cart.eta) {
      throw new CommerceError(
        POLICY_CODES.EMPTY_CART,
        "Your cart is empty. Add at least one dish before previewing an order.",
        400
      );
    }

    const failedCheck = cart.policyChecks.find((c) => !c.allowed);
    if (failedCheck) {
      throw new CommerceError(
        failedCheck.code,
        failedCheck.message,
        422,
        cart.policyChecks,
        failedCheck.details
      );
    }

    const ttlSeconds = getConfirmationTtlSeconds();
    const confirmationId = generateOpaqueToken("cfm");
    const tokenHash = hashConfirmationId(confirmationId);
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

    await tx.query(
      `INSERT INTO order_confirmations
        (token_hash, user_id, cart_id, cart_digest, total, requires_high_value_ack, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        tokenHash,
        user.userId,
        cart.cartId,
        cart.cartDigest,
        cart.total,
        cart.requiresHighValueConfirmation,
        expiresAt.toISOString(),
      ]
    );

    const summary = cart.requiresHighValueConfirmation
      ? `Preview ready for ₹${cart.total} from ${cart.restaurantName}. Because this total exceeds ₹${HIGH_VALUE_ORDER_THRESHOLD}, an additional explicit confirmation is required before placing the order.`
      : `Preview ready for ₹${cart.total} from ${cart.restaurantName} (ETA ~${cart.eta.minutes} min). Ask the user for explicit "yes" before calling place_order.`;

    return {
      confirmationId,
      expiresAt: expiresAt.toISOString(),
      ttlSeconds,
      requiresHighValueConfirmation: cart.requiresHighValueConfirmation,
      highValueThreshold: HIGH_VALUE_ORDER_THRESHOLD,
      cart,
      deliveryAddress,
      eta: cart.eta,
      message: summary,
      allergenDisclaimer: ALLERGEN_DISCLAIMER,
    };
  });
}

export interface PlaceOrderInput {
  confirmationId: string;
  confirmHighValue?: boolean;
  deliveryAddress?: string;
}

export async function placeOrder(
  user: UserProfile,
  input: PlaceOrderInput
): Promise<OrderView> {
  const rawConfirmId = input.confirmationId?.trim();
  if (!rawConfirmId) {
    throw new CommerceError(
      POLICY_CODES.CONFIRMATION_MISSING,
      "A valid confirmation_id from preview_order is required before placing an order.",
      400
    );
  }

  const tokenHash = hashConfirmationId(rawConfirmId);

  return withTransaction(async (tx) => {
    const confRes = await tx.query<{
      token_hash: string;
      user_id: string;
      cart_id: string;
      cart_digest: string;
      total: number;
      requires_high_value_ack: boolean;
      expires_at: string | Date;
      consumed_at: string | Date | null;
    }>(`SELECT * FROM order_confirmations WHERE token_hash = $1`, [tokenHash]);

    if (confRes.rows.length === 0) {
      throw new CommerceError(
        POLICY_CODES.CONFIRMATION_INVALID,
        "Invalid confirmation_id. Call preview_order to obtain a valid confirmation.",
        403
      );
    }

    const conf = confRes.rows[0];
    if (conf.user_id !== user.userId) {
      throw new CommerceError(
        POLICY_CODES.OWNERSHIP_MISMATCH,
        "This confirmation_id does not belong to the authenticated user.",
        403
      );
    }
    if (conf.consumed_at) {
      throw new CommerceError(
        POLICY_CODES.CONFIRMATION_USED,
        "This confirmation_id has already been used. Call preview_order for a new confirmation.",
        409
      );
    }
    if (new Date(conf.expires_at).getTime() <= Date.now()) {
      throw new CommerceError(
        POLICY_CODES.CONFIRMATION_EXPIRED,
        "This confirmation_id has expired. Call preview_order to generate a fresh preview.",
        410
      );
    }

    const deliveryAddress = getEffectiveDeliveryAddress(user, input.deliveryAddress);
    const cart = await buildCartViewWithClient(tx, user, deliveryAddress);

    if (cart.items.length === 0 || !cart.restaurantId || !cart.restaurantName || !cart.eta) {
      throw new CommerceError(
        POLICY_CODES.EMPTY_CART,
        "Your cart is empty. Cannot place an order.",
        400
      );
    }

    // Verify exact cart digest & total match what the user approved in preview_order
    if (cart.cartDigest !== conf.cart_digest || cart.total !== Number(conf.total)) {
      throw new CommerceError(
        POLICY_CODES.CONFIRMATION_STALE_CART,
        "Your cart or delivery address changed after preview_order. Call preview_order again and confirm the updated total.",
        409,
        cart.policyChecks,
        { previewTotal: Number(conf.total), currentTotal: cart.total }
      );
    }

    // Re-check all policy rules inside the placement transaction
    const failed = cart.policyChecks.find((c) => !c.allowed);
    if (failed) {
      throw new CommerceError(failed.code, failed.message, 422, cart.policyChecks, failed.details);
    }

    // Enforce second explicit confirmation for orders above ₹2,000
    if (
      (conf.requires_high_value_ack || cart.total > HIGH_VALUE_ORDER_THRESHOLD) &&
      input.confirmHighValue !== true
    ) {
      throw new CommerceError(
        POLICY_CODES.HIGH_VALUE_ACK_REQUIRED,
        `Order total ₹${cart.total} is above ₹${HIGH_VALUE_ORDER_THRESHOLD}. Ask the user to confirm this high-value amount again and call place_order with confirm_high_value: true.`,
        409,
        cart.policyChecks,
        { total: cart.total, threshold: HIGH_VALUE_ORDER_THRESHOLD }
      );
    }

    // Atomic single-use consumption prevents concurrent replay
    const consumeRes = await tx.query<{ token_hash: string }>(
      `UPDATE order_confirmations
          SET consumed_at = NOW()
        WHERE token_hash = $1 AND consumed_at IS NULL
      RETURNING token_hash`,
      [tokenHash]
    );
    if (consumeRes.rowCount === 0) {
      throw new CommerceError(
        POLICY_CODES.CONFIRMATION_USED,
        "This confirmation_id has already been consumed.",
        409
      );
    }

    const orderId = generateId("ORD");
    const nowIso = new Date().toISOString();

    await tx.query(
      `INSERT INTO orders
        (id, user_id, restaurant_id, restaurant_name, status, items_json,
         subtotal, delivery_fee, taxes, total, delivery_address,
         eta_minutes, eta_mode, manual_stage_offset, placed_at, updated_at)
       VALUES ($1,$2,$3,$4,'PLACED',$5::jsonb,$6,$7,$8,$9,$10,$11,$12,0,$13,$13)`,
      [
        orderId,
        user.userId,
        cart.restaurantId,
        cart.restaurantName,
        JSON.stringify(cart.items),
        cart.subtotal,
        cart.deliveryFee,
        cart.taxes,
        cart.total,
        deliveryAddress,
        cart.eta.minutes,
        cart.eta.mode,
        nowIso,
      ]
    );

    const eventId = generateId("evt");
    await tx.query(
      `INSERT INTO order_events (id, order_id, status, source, note, created_at)
       VALUES ($1, $2, 'PLACED', 'system', $3, $4)`,
      [eventId, orderId, ORDER_TIMELINE_NOTES.PLACED, nowIso]
    );

    // Clear cart atomically
    if (cart.cartId) {
      await tx.query(`DELETE FROM cart_items WHERE cart_id = $1`, [cart.cartId]);
      await tx.query(
        `UPDATE carts SET restaurant_id = NULL, version = version + 1, updated_at = NOW() WHERE id = $1`,
        [cart.cartId]
      );
    }

    return {
      id: orderId,
      restaurantId: cart.restaurantId,
      restaurantName: cart.restaurantName,
      status: "PLACED",
      items: cart.items,
      subtotal: cart.subtotal,
      deliveryFee: cart.deliveryFee,
      taxes: cart.taxes,
      total: cart.total,
      deliveryAddress,
      etaMinutes: cart.eta.minutes,
      etaMode: cart.eta.mode,
      placedAt: nowIso,
      updatedAt: nowIso,
      cancelledAt: null,
      canCancel: true,
      events: [
        {
          status: "PLACED",
          timestamp: nowIso,
          source: "system",
          note: ORDER_TIMELINE_NOTES.PLACED,
        },
      ],
    };
  });
}

async function syncOrderLifecycle(row: OrderRow): Promise<OrderView> {
  const placedAtMs = new Date(row.placed_at).getTime();
  let currentStatus = row.status;

  if (row.status !== "CANCELLED" && row.status !== "DELIVERED") {
    const computed = computeOrderStatusFromElapsed(
      placedAtMs,
      Date.now(),
      Number(row.manual_stage_offset ?? 0)
    );
    if (computed !== row.status) {
      const stages: OrderStatus[] = [
        "PLACED",
        "ACCEPTED",
        "PREPARING",
        "OUT_FOR_DELIVERY",
        "DELIVERED",
      ];
      const oldIdx = stages.indexOf(row.status);
      const newIdx = stages.indexOf(computed);

      await dbQuery(`UPDATE orders SET status = $2, updated_at = NOW() WHERE id = $1`, [
        row.id,
        computed,
      ]);

      for (let idx = Math.max(1, oldIdx + 1); idx <= newIdx; idx++) {
        const st = stages[idx];
        await dbQuery(
          `INSERT INTO order_events (id, order_id, status, source, note)
           VALUES ($1, $2, $3, 'simulator', $4)`,
          [generateId("evt"), row.id, st, ORDER_TIMELINE_NOTES[st]]
        );
      }
      currentStatus = computed;
    }
  }

  const eventsRes = await dbQuery<{
    status: OrderStatus;
    source: string;
    note: string;
    created_at: string | Date;
  }>(
    `SELECT status, source, note, created_at FROM order_events
      WHERE order_id = $1 ORDER BY created_at ASC`,
    [row.id]
  );

  const items = Array.isArray(row.items_json)
    ? row.items_json
    : typeof row.items_json === "string"
      ? (JSON.parse(row.items_json) as CartItemView[])
      : [];

  return {
    id: row.id,
    restaurantId: row.restaurant_id,
    restaurantName: row.restaurant_name,
    status: currentStatus,
    items,
    subtotal: Number(row.subtotal),
    deliveryFee: Number(row.delivery_fee),
    taxes: Number(row.taxes),
    total: Number(row.total),
    deliveryAddress: row.delivery_address,
    etaMinutes: Number(row.eta_minutes),
    etaMode: row.eta_mode,
    placedAt: toIso(row.placed_at),
    updatedAt: new Date().toISOString(),
    cancelledAt: row.cancelled_at ? toIso(row.cancelled_at) : null,
    canCancel: canCancelOrder(currentStatus),
    events: eventsRes.rows.map((e) => ({
      status: e.status,
      timestamp: toIso(e.created_at),
      source: e.source,
      note: e.note,
    })),
  };
}

export async function trackOrder(user: UserProfile, orderId?: string): Promise<OrderView> {
  let row: OrderRow | undefined;
  if (orderId?.trim()) {
    const res = await dbQuery<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId.trim()]);
    if (res.rows.length === 0) {
      throw new CommerceError(
        POLICY_CODES.ORDER_NOT_FOUND,
        `Order '${orderId}' was not found.`,
        404
      );
    }
    if (res.rows[0].user_id !== user.userId) {
      throw new CommerceError(
        POLICY_CODES.OWNERSHIP_MISMATCH,
        "You do not have access to this order.",
        403
      );
    }
    row = res.rows[0];
  } else {
    const res = await dbQuery<OrderRow>(
      `SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 1`,
      [user.userId]
    );
    if (res.rows.length === 0) {
      throw new CommerceError(
        POLICY_CODES.ORDER_NOT_FOUND,
        "You have no orders yet.",
        404
      );
    }
    row = res.rows[0];
  }

  return syncOrderLifecycle(row);
}

export async function listOrders(user: UserProfile, limit = 15): Promise<OrderView[]> {
  const res = await dbQuery<OrderRow>(
    `SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT $2`,
    [user.userId, Math.min(Math.max(limit, 1), 50)]
  );
  const views: OrderView[] = [];
  for (const row of res.rows) {
    views.push(await syncOrderLifecycle(row));
  }
  return views;
}

export async function cancelOrder(
  user: UserProfile,
  orderId: string,
  reason?: string
): Promise<OrderView> {
  const res = await dbQuery<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId.trim()]);
  if (res.rows.length === 0) {
    throw new CommerceError(
      POLICY_CODES.ORDER_NOT_FOUND,
      `Order '${orderId}' was not found.`,
      404
    );
  }
  const row = res.rows[0];
  if (row.user_id !== user.userId) {
    throw new CommerceError(
      POLICY_CODES.OWNERSHIP_MISMATCH,
      "You cannot cancel an order belonging to another user.",
      403
    );
  }

  const current = await syncOrderLifecycle(row);
  if (!canCancelOrder(current.status)) {
    throw new CommerceError(
      POLICY_CODES.ORDER_NOT_CANCELLABLE,
      `Order ${orderId} cannot be cancelled because its status is ${current.status}.`,
      409
    );
  }

  const note = reason?.trim()
    ? `Order cancelled by user: ${reason.trim()}`
    : ORDER_TIMELINE_NOTES.CANCELLED;
  const nowIso = new Date().toISOString();

  await withTransaction(async (tx) => {
    await tx.query(
      `UPDATE orders SET status = 'CANCELLED', cancelled_at = $2, updated_at = $2 WHERE id = $1`,
      [orderId.trim(), nowIso]
    );
    await tx.query(
      `INSERT INTO order_events (id, order_id, status, source, note, created_at)
       VALUES ($1, $2, 'CANCELLED', 'user', $3, $4)`,
      [generateId("evt"), orderId.trim(), note, nowIso]
    );
  });

  const updated = await dbQuery<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId.trim()]);
  return syncOrderLifecycle(updated.rows[0]);
}

export async function advanceOrderStatus(user: UserProfile, orderId: string): Promise<OrderView> {
  const res = await dbQuery<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId.trim()]);
  if (res.rows.length === 0) {
    throw new CommerceError(POLICY_CODES.ORDER_NOT_FOUND, `Order '${orderId}' was not found.`, 404);
  }
  const row = res.rows[0];
  if (row.user_id !== user.userId) {
    throw new CommerceError(
      POLICY_CODES.OWNERSHIP_MISMATCH,
      "You do not have access to this order.",
      403
    );
  }
  if (row.status === "CANCELLED" || row.status === "DELIVERED") {
    return syncOrderLifecycle(row);
  }
  const stages: OrderStatus[] = [
    "PLACED",
    "ACCEPTED",
    "PREPARING",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
  ];
  const current = await syncOrderLifecycle(row);
  const currentIdx = Math.max(0, stages.indexOf(current.status));
  const nextOffset = Math.min(4, currentIdx + 1);

  await dbQuery(
    `UPDATE orders SET manual_stage_offset = $2, updated_at = NOW() WHERE id = $1`,
    [orderId.trim(), nextOffset]
  );

  const refreshed = await dbQuery<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId.trim()]);
  return syncOrderLifecycle(refreshed.rows[0]);
}

/**
 * G2 Preference Memory: summarizes past orders for "your usual?" prompts.
 */
export async function getUserPreferenceMemory(user: UserProfile): Promise<{
  totalOrders: number;
  favoriteRestaurant: { id: string; name: string; orderCount: number } | null;
  topDishes: Array<{ dishId: string; name: string; restaurantId: string; restaurantName: string; count: number }>;
}> {
  const orders = await listOrders(user, 20);
  const validOrders = orders.filter((o) => o.status !== "CANCELLED");
  if (validOrders.length === 0) {
    return { totalOrders: 0, favoriteRestaurant: null, topDishes: [] };
  }

  const restCounts = new Map<string, { id: string; name: string; count: number }>();
  const dishCounts = new Map<
    string,
    { dishId: string; name: string; restaurantId: string; restaurantName: string; count: number }
  >();

  for (const o of validOrders) {
    const rEntry = restCounts.get(o.restaurantId) ?? {
      id: o.restaurantId,
      name: o.restaurantName,
      count: 0,
    };
    rEntry.count += 1;
    restCounts.set(o.restaurantId, rEntry);

    for (const item of o.items) {
      const dEntry = dishCounts.get(item.dishId) ?? {
        dishId: item.dishId,
        name: item.name,
        restaurantId: o.restaurantId,
        restaurantName: o.restaurantName,
        count: 0,
      };
      dEntry.count += item.quantity;
      dishCounts.set(item.dishId, dEntry);
    }
  }

  const favorite = [...restCounts.values()].sort((a, b) => b.count - a.count)[0];
  const topDishes = [...dishCounts.values()].sort((a, b) => b.count - a.count).slice(0, 3);

  return {
    totalOrders: validOrders.length,
    favoriteRestaurant: favorite
      ? { id: favorite.id, name: favorite.name, orderCount: favorite.count }
      : null,
    topDishes,
  };
}
