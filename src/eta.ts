import type { SERVED_CITIES } from "./profile";

// Delivery ETA, pure (PLAN "Dataset facts": ETA = longest prep time + travel to the
// customer, assumed 2 min per km + 3 min). The customer is placed at the area of their
// delivery address, or, without one, at the median of their city's restaurant coordinates.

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

// Delivery areas a profile address can name, with each locality's approximate centre.
// There is no geocoder, so the area (not the free-text address line) places the customer.
// All lie within 15 km of their city's centre (a test checks).
export const CITY_AREAS: Readonly<Record<ServedCity, Readonly<Record<string, LatLng>>>> = {
  Bengaluru: {
    Koramangala: { lat: 12.9352, lng: 77.6245 },
    Indiranagar: { lat: 12.9719, lng: 77.6412 },
    Jayanagar: { lat: 12.925, lng: 77.5838 },
    Malleshwaram: { lat: 13.0031, lng: 77.5643 },
    "MG Road": { lat: 12.9756, lng: 77.6066 },
    "HSR Layout": { lat: 12.9116, lng: 77.6474 },
  },
  Mumbai: {
    "Bandra West": { lat: 19.0596, lng: 72.8295 },
    "Andheri East": { lat: 19.1136, lng: 72.8697 },
    Dadar: { lat: 19.0178, lng: 72.8478 },
    Powai: { lat: 19.1176, lng: 72.906 },
    Chembur: { lat: 19.0522, lng: 72.9005 },
    Worli: { lat: 19.0176, lng: 72.8172 },
  },
  Delhi: {
    "Connaught Place": { lat: 28.6315, lng: 77.2167 },
    "Karol Bagh": { lat: 28.6519, lng: 77.1909 },
    "Lajpat Nagar": { lat: 28.5677, lng: 77.2433 },
    "Rajouri Garden": { lat: 28.6492, lng: 77.1226 },
    "Hauz Khas": { lat: 28.5494, lng: 77.2001 },
    "Mayur Vihar": { lat: 28.6077, lng: 77.2938 },
  },
  Hyderabad: {
    "Banjara Hills": { lat: 17.4156, lng: 78.4347 },
    Ameerpet: { lat: 17.4375, lng: 78.4482 },
    Secunderabad: { lat: 17.4399, lng: 78.4983 },
    Charminar: { lat: 17.3616, lng: 78.4747 },
    Begumpet: { lat: 17.4447, lng: 78.4664 },
    Dilsukhnagar: { lat: 17.3687, lng: 78.5247 },
  },
  Chennai: {
    "T. Nagar": { lat: 13.0418, lng: 80.2341 },
    "Anna Nagar": { lat: 13.085, lng: 80.2101 },
    Mylapore: { lat: 13.0368, lng: 80.2676 },
    Egmore: { lat: 13.0732, lng: 80.2609 },
    Adyar: { lat: 13.0012, lng: 80.2565 },
    Royapuram: { lat: 13.1137, lng: 80.2954 },
  },
  Pune: {
    Shivajinagar: { lat: 18.5308, lng: 73.8475 },
    "Koregaon Park": { lat: 18.5362, lng: 73.8939 },
    Kothrud: { lat: 18.5074, lng: 73.8077 },
    Deccan: { lat: 18.5167, lng: 73.8415 },
    "Viman Nagar": { lat: 18.5679, lng: 73.9143 },
    Hadapsar: { lat: 18.5089, lng: 73.926 },
  },
};

// The area's canonical name in this city ("koramangala" → "Koramangala"), or null.
export function findArea(city: string, area: string): string | null {
  if (!Object.hasOwn(CITY_AREAS, city)) return null;
  const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return Object.keys(CITY_AREAS[city as ServedCity]).find((a) => key(a) === key(area)) ?? null;
}

// Where an order to this city (and area, if it is one of the city's) is delivered: the
// area's centre, else the city's. Null for a city we don't serve.
export function deliveryPoint(city: string, area?: string | null): LatLng | null {
  if (!Object.hasOwn(CITY_CENTRES, city)) return null;
  const named = area ? findArea(city, area) : null;
  return named ? CITY_AREAS[city as ServedCity][named]! : CITY_CENTRES[city as ServedCity];
}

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

// ETA for a customer in `city` (in `area` when given); null when the city isn't served.
export function etaFromCity(city: string, restaurant: LatLng, prepMinutes: readonly number[], area?: string | null): Eta | null {
  const customer = deliveryPoint(city, area);
  return customer ? estimateEta({ prepMinutes, restaurant, customer }) : null;
}
