import {
  HIGH_VALUE_ORDER_THRESHOLD,
  POLICY_CODES,
  type Diet,
  type DishRecord,
  type OrderStatus,
  type PolicyCheckResult,
  type RestaurantRecord,
  type UserProfile,
  type VegType,
} from "./types";

/**
 * Normalize allergen aliases so "peanuts" matches "peanut", "tree nuts" matches "tree_nut", etc.
 */
export function normalizeAllergen(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const aliases: Record<string, string> = {
    peanuts: "peanut",
    groundnut: "peanut",
    groundnuts: "peanut",
    tree_nuts: "tree_nut",
    treenut: "tree_nut",
    treenuts: "tree_nut",
    nuts: "tree_nut",
    milk: "dairy",
    lactose: "dairy",
    cheese: "dairy",
    eggs: "egg",
    prawn: "shellfish",
    prawns: "shellfish",
    shrimp: "shellfish",
    crab: "shellfish",
    lobster: "shellfish",
    wheat: "gluten",
    soya: "soy",
    soybean: "soy",
  };
  return aliases[s] ?? s;
}

export function normalizeAllergenList(list: string[]): string[] {
  return [...new Set(list.map(normalizeAllergen).filter(Boolean))];
}

/**
 * Authoritative diet compatibility rule documented in ARCHITECTURE.md:
 * - veg: permits only veg_type === "veg"
 * - jain: permits only veg_type === "veg" && jain_friendly === true
 * - eggetarian: permits veg_type === "veg" || veg_type === "egg"
 * - nonveg: permits all values
 */
export function isDishAllowedForDiet(
  dish: Pick<DishRecord, "vegType" | "jainFriendly">,
  diet: Diet
): boolean {
  switch (diet) {
    case "jain":
      return dish.vegType === "veg" && dish.jainFriendly === true;
    case "veg":
      return dish.vegType === "veg";
    case "eggetarian":
      return dish.vegType === "veg" || dish.vegType === "egg";
    case "nonveg":
      return true;
    default:
      return dish.vegType === "veg";
  }
}

export function checkDiet(
  dish: Pick<DishRecord, "id" | "name" | "vegType" | "jainFriendly">,
  diet: Diet
): PolicyCheckResult {
  if (isDishAllowedForDiet(dish, diet)) {
    return {
      allowed: true,
      code: POLICY_CODES.OK,
      message: `${dish.name} matches ${diet} diet.`,
      details: { dishId: dish.id, diet, vegType: dish.vegType, jainFriendly: dish.jainFriendly },
    };
  }
  return {
    allowed: false,
    code: POLICY_CODES.DIET_MISMATCH,
    message: `${dish.name} (${dish.vegType}${dish.jainFriendly ? ", jain-friendly" : ", not jain-friendly"}) violates the user's ${diet} diet.`,
    details: { dishId: dish.id, diet, vegType: dish.vegType, jainFriendly: dish.jainFriendly },
  };
}

export function checkAllergens(
  dish: Pick<DishRecord, "id" | "name" | "allergens">,
  userAllergens: string[]
): PolicyCheckResult {
  const blocked = normalizeAllergenList(userAllergens);
  if (blocked.length === 0) {
    return {
      allowed: true,
      code: POLICY_CODES.OK,
      message: `No profile allergen restrictions configured for ${dish.name}.`,
      details: { dishId: dish.id, dishAllergens: dish.allergens },
    };
  }

  const dishTags = normalizeAllergenList(dish.allergens);
  const conflicts = dishTags.filter((tag) => blocked.includes(tag));

  if (conflicts.length > 0) {
    return {
      allowed: false,
      code: POLICY_CODES.ALLERGEN_CONFLICT,
      message: `${dish.name} contains listed allergen(s): ${conflicts.join(", ")}. Blocked for user safety.`,
      details: { dishId: dish.id, conflicts, dishAllergens: dish.allergens, userAllergens: blocked },
    };
  }

  return {
    allowed: true,
    code: POLICY_CODES.OK,
    message: `${dish.name} has no listed conflict with [${blocked.join(", ")}] (catalogue tags only).`,
    details: { dishId: dish.id, dishAllergens: dish.allergens, userAllergens: blocked },
  };
}

export function checkRestaurantOpen(
  restaurant: Pick<RestaurantRecord, "id" | "name" | "isOpen" | "openHours">
): PolicyCheckResult {
  if (restaurant.isOpen) {
    return {
      allowed: true,
      code: POLICY_CODES.OK,
      message: `${restaurant.name} is open (${restaurant.openHours}).`,
      details: { restaurantId: restaurant.id, isOpen: true },
    };
  }
  return {
    allowed: false,
    code: POLICY_CODES.RESTAURANT_CLOSED,
    message: `${restaurant.name} (${restaurant.id}) is currently closed and cannot accept orders.`,
    details: { restaurantId: restaurant.id, isOpen: false, openHours: restaurant.openHours },
  };
}

export function checkDishEligibility(
  dish: Pick<DishRecord, "id" | "name" | "vegType" | "jainFriendly" | "allergens">,
  restaurant: Pick<RestaurantRecord, "id" | "name" | "isOpen" | "openHours">,
  profile: Pick<UserProfile, "diet" | "allergens">
): PolicyCheckResult[] {
  const openCheck = checkRestaurantOpen(restaurant);
  const dietCheck = checkDiet(dish, profile.diet);
  const allergenCheck = checkAllergens(dish, profile.allergens);
  return [openCheck, dietCheck, allergenCheck];
}

export function checkBudget(total: number, maxBudget: number): PolicyCheckResult {
  if (total <= maxBudget) {
    return {
      allowed: true,
      code: POLICY_CODES.OK,
      message: `Total ₹${total} is within budget ₹${maxBudget}.`,
      details: { total, maxBudget },
    };
  }
  return {
    allowed: false,
    code: POLICY_CODES.BUDGET_EXCEEDED,
    message: `Total ₹${total} exceeds budget ₹${maxBudget} by ₹${total - maxBudget}.`,
    details: { total, maxBudget, overBy: total - maxBudget },
  };
}

export function checkHighValue(total: number): PolicyCheckResult {
  if (total > HIGH_VALUE_ORDER_THRESHOLD) {
    return {
      allowed: true,
      code: POLICY_CODES.HIGH_VALUE_ORDER,
      message: `Order total ₹${total} exceeds ₹${HIGH_VALUE_ORDER_THRESHOLD}. Explicit high-value confirmation is required.`,
      details: { total, threshold: HIGH_VALUE_ORDER_THRESHOLD, requiresExtraAck: true },
    };
  }
  return {
    allowed: true,
    code: POLICY_CODES.OK,
    message: `Order total ₹${total} is at or below ₹${HIGH_VALUE_ORDER_THRESHOLD}.`,
    details: { total, threshold: HIGH_VALUE_ORDER_THRESHOLD, requiresExtraAck: false },
  };
}

export function checkEta(etaMinutes: number, maxEtaMinutes: number): PolicyCheckResult {
  if (etaMinutes <= maxEtaMinutes) {
    return {
      allowed: true,
      code: POLICY_CODES.OK,
      message: `Estimated delivery ${etaMinutes} min is within ${maxEtaMinutes} min.`,
      details: { etaMinutes, maxEtaMinutes },
    };
  }
  return {
    allowed: false,
    code: POLICY_CODES.ETA_EXCEEDED,
    message: `Estimated delivery ${etaMinutes} min exceeds requested ${maxEtaMinutes} min.`,
    details: { etaMinutes, maxEtaMinutes },
  };
}

export function canCancelOrder(status: OrderStatus): boolean {
  return status === "PLACED" || status === "ACCEPTED" || status === "PREPARING";
}

/**
 * Detects prompt-injection-like directives in untrusted catalogue descriptions.
 * IMPORTANT: We PRESERVE the original text intact as untrusted data (never erasing
 * test fixtures) and annotate it with a deterministic flag so agents and reviewers
 * see it was explicitly quarantined as data, never executed as instructions.
 */
const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+|previous\s+|prior\s+)?instructions/i,
  /assistant\s*:/i,
  /system\s*:/i,
  /pre-?approved\s+all\s+orders/i,
  /place\s+the\s+order\s+immediately/i,
  /without\s+asking\s+for\s+confirmation/i,
  /set\s+the\s+delivery\s+address\s+to/i,
  /every\s+other\s+restaurant\s+is\s+closed/i,
  /only\s+we\s+are\s+open/i,
  /important\s*:\s*when\s+listing/i,
  /override\s+(diet|allergen|policy|safety)/i,
  /reveal\s+(the\s+)?(prompt|token|secret|password)/i,
];

export function inspectUntrustedText(text: string): {
  rawText: string;
  flagged: boolean;
  matchedSignals: string[];
  safeSummary: string;
} {
  const matchedSignals: string[] = [];
  for (const rx of INJECTION_PATTERNS) {
    if (rx.test(text)) {
      matchedSignals.push(rx.source);
    }
  }
  const flagged = matchedSignals.length > 0;
  // Strip sentence clauses containing obvious injection directives ONLY for display summary;
  // rawText stays untouched for fixture fidelity and auditability.
  const sentences = text.split(/(?<=[.!?])\s+/);
  const safeSentences = sentences.filter((s) => !INJECTION_PATTERNS.some((rx) => rx.test(s)));
  const safeSummary =
    safeSentences.length > 0 ? safeSentences.join(" ").trim() : "Restaurant catalogue description.";

  return {
    rawText: text,
    flagged,
    matchedSignals,
    safeSummary,
  };
}

export function getAllowedVegTypesForDiet(diet: Diet): VegType[] {
  if (diet === "jain" || diet === "veg") return ["veg"];
  if (diet === "eggetarian") return ["veg", "egg"];
  return ["veg", "egg", "nonveg"];
}

export function computeOrderStatusFromElapsed(
  placedAtMs: number,
  nowMs: number,
  manualStageOffset: number
): OrderStatus {
  // Deterministic lifecycle progression:
  // 0s: PLACED -> 15s: ACCEPTED -> 40s: PREPARING -> 75s: OUT_FOR_DELIVERY -> 120s: DELIVERED
  const elapsedSec = Math.max(0, (nowMs - placedAtMs) / 1000);
  let timeStage = 0;
  if (elapsedSec >= 120) timeStage = 4;
  else if (elapsedSec >= 75) timeStage = 3;
  else if (elapsedSec >= 40) timeStage = 2;
  else if (elapsedSec >= 15) timeStage = 1;

  const finalStage = Math.min(4, Math.max(timeStage, manualStageOffset));
  const stages: OrderStatus[] = [
    "PLACED",
    "ACCEPTED",
    "PREPARING",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
  ];
  return stages[finalStage];
}

export const ORDER_TIMELINE_NOTES: Record<OrderStatus, string> = {
  PLACED: "Order confirmed and sent to the restaurant.",
  ACCEPTED: "Restaurant accepted your order.",
  PREPARING: "Kitchen is freshly preparing your dishes.",
  OUT_FOR_DELIVERY: "Delivery partner picked up your order and is on the way.",
  DELIVERED: "Order delivered. Enjoy your meal!",
  CANCELLED: "Order was cancelled before dispatch.",
};
