import type { SERVED_CITIES } from "./profile";

// Delivery ETA, pure (PLAN "Dataset facts": ETA = longest prep time + travel from the
// city's median coordinates, assumed 2 min per km + 3 min). Profiles hold a city, not an
// address, so the customer is placed at the median of that city's restaurant coordinates.

export const ETA_ASSUMPTIONS = {
  travelMinutesPerKm: 2,
  travelBaseMinutes: 3,
  earthRadiusKm: 6371,
} as const;

export type LatLng = { lat: number; lng: number };
export type ServedCity = (typeof SERVED_CITIES)[number];

// Median restaurant lat and lng per city, from data/restaurants.json (a test recomputes them).
export const CITY_CENTRES: Readonly<Record<ServedCity, LatLng>> = {
  Bengaluru: { lat: 12.96194, lng: 77.595915 },
  Mumbai: { lat: 19.0527, lng: 72.871245 },
  Delhi: { lat: 28.62273, lng: 77.215905 },
  Hyderabad: { lat: 17.381755, lng: 78.45808 },
  Chennai: { lat: 13.063035, lng: 80.266845 },
  Pune: { lat: 18.51207, lng: 73.86963 },
};

export type Eta = { minutes: number; breakdown: { prep: number; travel: number }; distanceKm: number };

const toRadians = (deg: number) => (deg * Math.PI) / 180;

export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * ETA_ASSUMPTIONS.earthRadiusKm * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Rounded up, so the estimate errs late rather than early.
export function travelMinutes(distanceKm: number): number {
  return Math.ceil(ETA_ASSUMPTIONS.travelBaseMinutes + ETA_ASSUMPTIONS.travelMinutesPerKm * distanceKm);
}

// Items are prepared in parallel, so the longest prep time counts, not the sum.
export function estimateEta(input: { prepMinutes: readonly number[]; restaurant: LatLng; customer: LatLng }): Eta {
  const { prepMinutes, restaurant, customer } = input;
  if (prepMinutes.length === 0) throw new RangeError("ETA needs at least one item");
  if (prepMinutes.some((p) => !Number.isFinite(p) || p < 0)) throw new RangeError("prep minutes must be non-negative numbers");
  const prep = Math.ceil(Math.max(...prepMinutes));
  const distanceKm = haversineKm(restaurant, customer);
  const travel = travelMinutes(distanceKm);
  return { minutes: prep + travel, breakdown: { prep, travel }, distanceKm };
}

// ETA for a customer in `city`; null when the city has no centre (not served).
export function etaFromCity(city: string, restaurant: LatLng, prepMinutes: readonly number[]): Eta | null {
  const customer = Object.hasOwn(CITY_CENTRES, city) ? CITY_CENTRES[city as ServedCity] : undefined;
  return customer ? estimateEta({ prepMinutes, restaurant, customer }) : null;
}
