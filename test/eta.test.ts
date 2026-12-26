import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CITY_AREAS, CITY_CENTRES, deliveryPoint, estimateEta, etaFromCity, ETA_ASSUMPTIONS, findArea, haversineKm, travelMinutes } from "../src/eta";

const KM_PER_DEGREE = (6371 * Math.PI) / 180; // 111.195 km along a meridian or the equator

describe("ETA assumptions", () => {
  it("are the PLAN.md values, named in one place", () => {
    expect(ETA_ASSUMPTIONS).toEqual({ travelMinutesPerKm: 2, travelBaseMinutes: 3, earthRadiusKm: 6371 });
  });

  it("city centres are the median restaurant coordinates of each city in the dataset", () => {
    type Row = { city: string; lat: number; lng: number };
    const rows = JSON.parse(readFileSync(resolve(__dirname, "../data/restaurants.json"), "utf8")) as Row[];
    const median = (xs: number[]) => {
      const s = [...xs].sort((a, b) => a - b);
      const m = s.length >> 1;
      return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
    };
    const cities = [...new Set(rows.map((r) => r.city))].sort();
    expect(Object.keys(CITY_CENTRES).sort()).toEqual(cities);
    for (const city of cities) {
      const inCity = rows.filter((r) => r.city === city);
      const centre = CITY_CENTRES[city as keyof typeof CITY_CENTRES];
      expect(centre.lat, city).toBeCloseTo(median(inCity.map((r) => r.lat)), 6);
      expect(centre.lng, city).toBeCloseTo(median(inCity.map((r) => r.lng)), 6);
    }
  });
});

describe("haversineKm", () => {
  it("one degree along the equator or a meridian is 111.195 km", () => {
    expect(haversineKm({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(KM_PER_DEGREE, 3);
    expect(haversineKm({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(KM_PER_DEGREE, 3);
  });

  it("is zero for the same point and symmetric", () => {
    const a = { lat: 12.97, lng: 77.59 };
    const b = { lat: 13.04, lng: 77.61 };
    expect(haversineKm(a, a)).toBe(0);
    expect(haversineKm(a, b)).toBeCloseTo(haversineKm(b, a), 10);
  });
});

describe("travelMinutes", () => {
  it("is 3 min plus 2 min per km, rounded up to a whole minute", () => {
    expect(travelMinutes(0)).toBe(3);
    expect(travelMinutes(1)).toBe(5);
    expect(travelMinutes(1.01)).toBe(6);
    expect(travelMinutes(9.128)).toBe(22);
  });
});

describe("estimateEta", () => {
  const centre = { lat: 12.96194, lng: 77.595915 };

  it("single item at the city centre: prep + 3 min base travel", () => {
    expect(estimateEta({ prepMinutes: [20], restaurant: centre, customer: centre })).toEqual({
      minutes: 23,
      breakdown: { prep: 20, travel: 3 },
      distanceKm: 0,
    });
  });

  it("multi-item carts use the longest prep time, not the sum", () => {
    const eta = estimateEta({ prepMinutes: [10, 25, 15], restaurant: centre, customer: centre });
    expect(eta.breakdown.prep).toBe(25);
    expect(eta.minutes).toBe(28);
  });

  it("known distance: 0.01 degrees north is 1.112 km, so travel is ceil(3 + 2.224) = 6 min", () => {
    const north = { lat: centre.lat + 0.01, lng: centre.lng };
    const eta = estimateEta({ prepMinutes: [15], restaurant: north, customer: centre });
    expect(eta.distanceKm).toBeCloseTo(KM_PER_DEGREE / 100, 3);
    expect(eta).toMatchObject({ minutes: 21, breakdown: { prep: 15, travel: 6 } });
  });

  it("minutes is always an integer", () => {
    const eta = estimateEta({ prepMinutes: [12.5], restaurant: { lat: 13.0, lng: 77.6 }, customer: centre });
    expect(Number.isInteger(eta.minutes)).toBe(true);
    expect(eta.minutes).toBe(eta.breakdown.prep + eta.breakdown.travel);
  });

  it("rejects an empty item list and invalid prep times", () => {
    expect(() => estimateEta({ prepMinutes: [], restaurant: centre, customer: centre })).toThrow(RangeError);
    expect(() => estimateEta({ prepMinutes: [-5], restaurant: centre, customer: centre })).toThrow(RangeError);
    expect(() => estimateEta({ prepMinutes: [Number.NaN], restaurant: centre, customer: centre })).toThrow(RangeError);
  });
});

describe("etaFromCity", () => {
  // Hand-checked with an independent equirectangular distance (PLAN stage 1 exit: 5 restaurants).
  it.each([
    ["R001", "Bengaluru", { lat: 13.04221, lng: 77.61355 }, 9.128, 22],
    ["R002", "Mumbai", { lat: 19.11535, lng: 72.9464 }, 10.531, 25],
    ["R003", "Delhi", { lat: 28.5804, lng: 77.20297 }, 4.873, 13],
    ["R004", "Hyderabad", { lat: 17.33595, lng: 78.45687 }, 5.095, 14],
    ["R005", "Pune", { lat: 18.49226, lng: 73.90476 }, 4.31, 12],
  ] as const)("%s (%s): %f km, %i min travel", (_id, city, at, km, travel) => {
    const eta = etaFromCity(city, at, [20]);
    expect(eta?.distanceKm).toBeCloseTo(km, 2);
    expect(eta).toMatchObject({ minutes: 20 + travel, breakdown: { prep: 20, travel } });
  });

  it("different cities give different travel times for the same restaurant", () => {
    const r001 = { lat: 13.04221, lng: 77.61355 };
    const fromBengaluru = etaFromCity("Bengaluru", r001, [10])!;
    const fromChennai = etaFromCity("Chennai", r001, [10])!;
    expect(fromBengaluru.breakdown.travel).toBe(22);
    expect(fromChennai.distanceKm).toBeGreaterThan(250);
    expect(fromChennai.breakdown.travel).toBeGreaterThan(500);
  });

  it("returns null for a city without a centre (not served)", () => {
    expect(etaFromCity("Kolkata", { lat: 22.57, lng: 88.36 }, [10])).toBeNull();
  });
});

describe("delivery areas", () => {
  it("every served city has areas, each within 15 km of the city centre", () => {
    expect(Object.keys(CITY_AREAS).sort()).toEqual(Object.keys(CITY_CENTRES).sort());
    for (const [city, areas] of Object.entries(CITY_AREAS)) {
      expect(Object.keys(areas).length, city).toBeGreaterThanOrEqual(4);
      for (const [area, point] of Object.entries(areas)) expect(haversineKm(point, CITY_CENTRES[city as keyof typeof CITY_CENTRES]), area).toBeLessThan(15);
    }
  });

  it("finds an area by name in its own city only, ignoring case and punctuation", () => {
    expect(findArea("Bengaluru", "koramangala")).toBe("Koramangala");
    expect(findArea("Bengaluru", "hsr-layout")).toBe("HSR Layout");
    expect(findArea("Chennai", "t nagar")).toBe("T. Nagar");
    expect(findArea("Mumbai", "Koramangala")).toBeNull();
    expect(findArea("Kolkata", "Salt Lake")).toBeNull();
  });

  it("delivers to the area, else the city centre; an unserved city has no point", () => {
    expect(deliveryPoint("Bengaluru", "Koramangala")).toEqual(CITY_AREAS.Bengaluru.Koramangala);
    expect(deliveryPoint("Bengaluru")).toEqual(CITY_CENTRES.Bengaluru);
    expect(deliveryPoint("Bengaluru", null)).toEqual(CITY_CENTRES.Bengaluru);
    // An area from another city (say, a stale one after a move) falls back to the centre.
    expect(deliveryPoint("Mumbai", "Koramangala")).toEqual(CITY_CENTRES.Mumbai);
    expect(deliveryPoint("Kolkata", "Koramangala")).toBeNull();
  });

  it("an ETA from an area measures travel from that area", () => {
    const restaurant = CITY_AREAS.Bengaluru.Indiranagar;
    const near = etaFromCity("Bengaluru", restaurant, [10], "Indiranagar")!;
    const far = etaFromCity("Bengaluru", restaurant, [10], "Malleshwaram")!;
    expect(near.breakdown.travel).toBe(travelMinutes(0));
    expect(far.breakdown.travel).toBe(travelMinutes(haversineKm(restaurant, CITY_AREAS.Bengaluru.Malleshwaram)));
    expect(far.minutes).toBeGreaterThan(near.minutes);
    expect(etaFromCity("Bengaluru", restaurant, [10])).toEqual(estimateEta({ prepMinutes: [10], restaurant, customer: CITY_CENTRES.Bengaluru }));
  });
});
