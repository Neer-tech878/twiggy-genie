import { z } from "zod";

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const VEG_TYPES = ["veg", "egg", "nonveg"] as const;
export type VegType = (typeof VEG_TYPES)[number];

export const ALLERGENS = [
  "gluten",
  "tree_nut",
  "peanut",
  "soy",
  "dairy",
  "egg",
  "shellfish",
] as const;
export type Allergen = (typeof ALLERGENS)[number];

export const CITIES = [
  "Bengaluru",
  "Mumbai",
  "Delhi",
  "Hyderabad",
  "Pune",
  "Chennai",
] as const;
export type City = (typeof CITIES)[number];

export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const POLICY_CODES = {
  OK: "OK",
  ALLERGEN_CONFLICT: "ALLERGEN_CONFLICT",
  DIET_MISMATCH: "DIET_MISMATCH",
  RESTAURANT_CLOSED: "RESTAURANT_CLOSED",
  DISH_NOT_FOUND: "DISH_NOT_FOUND",
  RESTAURANT_NOT_FOUND: "RESTAURANT_NOT_FOUND",
  CROSS_RESTAURANT_CART: "CROSS_RESTAURANT_CART",
  EMPTY_CART: "EMPTY_CART",
  ETA_EXCEEDED: "ETA_EXCEEDED",
  BUDGET_EXCEEDED: "BUDGET_EXCEEDED",
  HIGH_VALUE_ORDER: "HIGH_VALUE_ORDER",
  CONFIRMATION_MISSING: "CONFIRMATION_MISSING",
  CONFIRMATION_INVALID: "CONFIRMATION_INVALID",
  CONFIRMATION_EXPIRED: "CONFIRMATION_EXPIRED",
  CONFIRMATION_USED: "CONFIRMATION_USED",
  CONFIRMATION_STALE_CART: "CONFIRMATION_STALE_CART",
  HIGH_VALUE_ACK_REQUIRED: "HIGH_VALUE_ACK_REQUIRED",
  OWNERSHIP_MISMATCH: "OWNERSHIP_MISMATCH",
  ORDER_NOT_FOUND: "ORDER_NOT_FOUND",
  ORDER_NOT_CANCELLABLE: "ORDER_NOT_CANCELLABLE",
  INVALID_QUANTITY: "INVALID_QUANTITY",
  UNTRUSTED_DATA_FLAGGED: "UNTRUSTED_DATA_FLAGGED",
  UNAUTHORIZED: "UNAUTHORIZED",
} as const;

export type PolicyCode = (typeof POLICY_CODES)[keyof typeof POLICY_CODES];

export interface PolicyCheckResult {
  allowed: boolean;
  code: PolicyCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface UserProfile {
  userId: string;
  email: string;
  name: string;
  city: string;
  address: string | null;
  lat: number | null;
  lng: number | null;
  diet: Diet;
  allergens: string[];
  defaultBudget: number;
  isEval: boolean;
}

export interface RestaurantRecord {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  openHours: string;
  isOpen: boolean;
  priceBand: number;
}

export interface DishRecord {
  id: string;
  restaurantId: string;
  name: string;
  vegType: VegType;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  price: number;
  prepMinutes: number;
  rating: number;
}

export interface EtaEstimate {
  minutes: number;
  prepMinutes: number;
  travelMinutes: number;
  distanceKm: number;
  mode: "address_haversine" | "city_centroid_simulated";
  note: string;
}

export interface CartItemView {
  dishId: string;
  restaurantId: string;
  name: string;
  vegType: VegType;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  prepMinutes: number;
}

export interface CartView {
  cartId: string | null;
  restaurantId: string | null;
  restaurantName: string | null;
  restaurantIsOpen: boolean | null;
  city: string | null;
  items: CartItemView[];
  itemCount: number;
  subtotal: number;
  deliveryFee: number;
  taxes: number;
  total: number;
  version: number;
  cartDigest: string;
  eta: EtaEstimate | null;
  requiresHighValueConfirmation: boolean;
  policyChecks: PolicyCheckResult[];
}

export interface OrderPreviewResult {
  confirmationId: string;
  expiresAt: string;
  ttlSeconds: number;
  requiresHighValueConfirmation: boolean;
  highValueThreshold: number;
  cart: CartView;
  deliveryAddress: string;
  eta: EtaEstimate;
  message: string;
  allergenDisclaimer: string;
}

export interface OrderEventView {
  status: OrderStatus;
  timestamp: string;
  source: string;
  note: string;
}

export interface OrderView {
  id: string;
  restaurantId: string;
  restaurantName: string;
  status: OrderStatus;
  items: CartItemView[];
  subtotal: number;
  deliveryFee: number;
  taxes: number;
  total: number;
  deliveryAddress: string;
  etaMinutes: number;
  etaMode: string;
  placedAt: string;
  updatedAt: string;
  cancelledAt: string | null;
  canCancel: boolean;
  events: OrderEventView[];
}

export const EvalTokenRequestSchema = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(z.string().trim().min(1)).default([]),
  city: z.string().trim().min(2).max(60),
  budget: z.number().finite().positive().max(100000).default(500),
  address: z.string().trim().max(300).optional(),
  lat: z.number().finite().min(-90).max(90).optional(),
  lng: z.number().finite().min(-180).max(180).optional(),
  name: z.string().trim().max(80).optional(),
});

export const SignupRequestSchema = z.object({
  email: z.string().trim().email().max(120),
  password: z.string().min(6).max(128),
  name: z.string().trim().min(1).max(80).default("Twiggy User"),
  city: z.string().trim().min(2).max(60).default("Bengaluru"),
  address: z.string().trim().max(300).optional(),
  lat: z.number().finite().min(-90).max(90).optional(),
  lng: z.number().finite().min(-180).max(180).optional(),
  diet: z.enum(DIETS).default("veg"),
  allergens: z.array(z.string().trim().min(1)).default([]),
  defaultBudget: z.number().finite().positive().max(100000).default(500),
});

export const LoginRequestSchema = z.object({
  email: z.string().trim().email().max(120),
  password: z.string().min(1).max(128),
});

export const ProfileUpdateSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  city: z.string().trim().min(2).max(60).optional(),
  address: z.string().trim().max(300).nullable().optional(),
  lat: z.number().finite().min(-90).max(90).nullable().optional(),
  lng: z.number().finite().min(-180).max(180).nullable().optional(),
  diet: z.enum(DIETS).optional(),
  allergens: z.array(z.string().trim().min(1)).optional(),
  defaultBudget: z.number().finite().positive().max(100000).optional(),
});

export const HIGH_VALUE_ORDER_THRESHOLD = 2000;
export const DELIVERY_FEE_FLAT = 35;
export const DELIVERY_FEE_FREE_ABOVE = 499;
export const TAX_RATE = 0.05;
export const ALLERGEN_DISCLAIMER =
  "Allergen checks use restaurant-supplied menu tags only and cannot guarantee absence of cross-contamination in the kitchen.";

export function computeFees(subtotal: number): { deliveryFee: number; taxes: number; total: number } {
  if (subtotal <= 0) {
    return { deliveryFee: 0, taxes: 0, total: 0 };
  }
  const deliveryFee = subtotal >= DELIVERY_FEE_FREE_ABOVE ? 0 : DELIVERY_FEE_FLAT;
  const taxes = Math.round(subtotal * TAX_RATE);
  const total = subtotal + deliveryFee + taxes;
  return { deliveryFee, taxes, total };
}
