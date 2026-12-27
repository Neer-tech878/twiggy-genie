import type { EtaEstimate, RestaurantRecord, UserProfile } from "./types";

/**
 * Deterministic city centroids used ONLY as a clearly labelled fallback when a
 * user profile (such as POST /api/eval/token) supplies a city without coordinates.
 */
export const CITY_CENTROIDS: Record<string, { lat: number; lng: number }> = {
  bengaluru: { lat: 12.9716, lng: 77.5946 },
  bangalore: { lat: 12.9716, lng: 77.5946 },
  mumbai: { lat: 19.076, lng: 72.8777 },
  delhi: { lat: 28.6139, lng: 77.209 },
  "new delhi": { lat: 28.6139, lng: 77.209 },
  hyderabad: { lat: 17.385, lng: 78.4867 },
  pune: { lat: 18.5204, lng: 73.8567 },
  chennai: { lat: 13.0827, lng: 80.2707 },
};

const EARTH_RADIUS_KM = 6371;
// Average urban delivery speed in km/h (plus 4 min handoff buffer)
const AVG_SPEED_KMH = 22;
const HANDOFF_MINUTES = 4;

export function normalizeCity(city: string): string {
  const key = city.trim().toLowerCase();
  if (key === "bangalore") return "bengaluru";
  if (key === "new delhi") return "delhi";
  return key;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function estimateEta(
  restaurant: Pick<RestaurantRecord, "lat" | "lng" | "city">,
  prepMinutes: number,
  user: Pick<UserProfile, "city" | "lat" | "lng" | "address">
): EtaEstimate {
  const safePrep = Math.max(5, Math.round(prepMinutes));

  if (typeof user.lat === "number" && typeof user.lng === "number") {
    const rawDist = haversineKm(restaurant.lat, restaurant.lng, user.lat, user.lng);
    const roadDist = Number((rawDist * 1.25).toFixed(1)); // road winding factor
    const travelMinutes = Math.max(6, Math.round((roadDist / AVG_SPEED_KMH) * 60) + HANDOFF_MINUTES);
    return {
      minutes: safePrep + travelMinutes,
      prepMinutes: safePrep,
      travelMinutes,
      distanceKm: roadDist,
      mode: "address_haversine",
      note: `Estimated from restaurant coordinates to saved delivery address (~${roadDist} km).`,
    };
  }

  // Fallback for eval-token or city-only profiles (no coordinates saved).
  const targetKey = normalizeCity(user.city || restaurant.city);
  const centroid = CITY_CENTROIDS[targetKey] ?? { lat: restaurant.lat, lng: restaurant.lng };
  const rawDist = haversineKm(restaurant.lat, restaurant.lng, centroid.lat, centroid.lng);
  // Clamp unreasonable cross-city preview distances in simulated fallback mode.
  const simulatedDist = Number(Math.min(Math.max(rawDist * 0.65, 1.8), 10.5).toFixed(1));
  const travelMinutes = Math.max(8, Math.round((simulatedDist / AVG_SPEED_KMH) * 60) + HANDOFF_MINUTES);

  return {
    minutes: safePrep + travelMinutes,
    prepMinutes: safePrep,
    travelMinutes,
    distanceKm: simulatedDist,
    mode: "city_centroid_simulated",
    note: `Simulated city-center ETA for ${user.city || restaurant.city} (no delivery coordinates on profile).`,
  };
}
