import { z } from "zod";
import { CITY_AREAS, findArea } from "./eta";

// The one profile schema used by every endpoint that accepts profile fields
// (eval token, register, profile update). Normalisation is pure and tested on its own.
// The eval token takes ProfileInput only, so eval users never have an address.

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const SERVED_CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;

const CITY_ALIASES: Record<string, (typeof SERVED_CITIES)[number]> = {
  bangalore: "Bengaluru",
  bombay: "Mumbai",
  madras: "Chennai",
  "new delhi": "Delhi",
};

// Dataset vocabulary (docs/data-audit.md, section b).
export const KNOWN_ALLERGENS = ["gluten", "dairy", "peanut", "tree_nut", "soy", "egg", "shellfish"] as const;

export type KnownAllergen = (typeof KNOWN_ALLERGENS)[number];

// The one alias table: common words for an ingredient -> the dataset allergen it falls
// under. Used for what users type (normaliseAllergen) and for the policy's second-layer
// dish-name check (src/policy/keywords.ts). Keys are singular, lowercase, snake_case;
// plurals ("cashews") are handled by the lookup. Ingredient words only: no dish names,
// and nothing ambiguous.
// Every key has a test in test/profile.test.ts.
export const ALLERGEN_ALIASES: Readonly<Record<string, KnownAllergen>> = {
  // peanut
  groundnut: "peanut",
  moongphali: "peanut",
  // tree_nut
  nut: "tree_nut",
  cashew: "tree_nut",
  kaju: "tree_nut",
  almond: "tree_nut",
  badam: "tree_nut",
  walnut: "tree_nut",
  akhrot: "tree_nut",
  pistachio: "tree_nut",
  pista: "tree_nut",
  hazelnut: "tree_nut",
  pecan: "tree_nut",
  macadamia: "tree_nut",
  // dairy
  milk: "dairy",
  lactose: "dairy",
  whey: "dairy",
  casein: "dairy",
  cheese: "dairy",
  paneer: "dairy",
  butter: "dairy",
  ghee: "dairy",
  cream: "dairy",
  malai: "dairy",
  curd: "dairy",
  dahi: "dairy",
  yogurt: "dairy",
  yoghurt: "dairy",
  lassi: "dairy",
  raita: "dairy",
  kheer: "dairy",
  khoa: "dairy",
  khoya: "dairy",
  // gluten
  wheat: "gluten",
  atta: "gluten",
  maida: "gluten",
  barley: "gluten",
  rye: "gluten",
  seitan: "gluten",
  bread: "gluten",
  naan: "gluten",
  roti: "gluten",
  paratha: "gluten",
  pasta: "gluten",
  noodle: "gluten",
  rava: "gluten", // semolina, i.e. wheat
  sooji: "gluten",
  // soy
  soya: "soy",
  soybean: "soy",
  tofu: "soy",
  edamame: "soy",
  // egg
  omelette: "egg",
  omelet: "egg",
  anda: "egg",
  // shellfish
  prawn: "shellfish",
  shrimp: "shellfish",
  jhinga: "shellfish",
  crab: "shellfish",
  lobster: "shellfish",
  crayfish: "shellfish",
  scampi: "shellfish",
};

export const MAX_ALLERGENS = 20;
export const MAX_ALLERGEN_LENGTH = 40;
export const MAX_BUDGET_RUPEES = 1_000_000;
// PLAN.md: a missing budget means ₹500. It's only ever a warning, so null is stored
// and readers apply this default.
export const DEFAULT_BUDGET_PAISE = 50_000;

export type NormalisedCity = { city: string; served: boolean };

// Served cities and aliases map to the canonical name. Any other plausible place name is
// kept as typed (trimmed) and marked not served, per PLAN.md. Returns null for junk.
export function normaliseCity(input: string): NormalisedCity | null {
  const typed = input.trim().replace(/\s+/g, " ");
  const key = typed.toLowerCase();
  const served = SERVED_CITIES.find((c) => c.toLowerCase() === key) ?? CITY_ALIASES[key];
  if (served) return { city: served, served: true };
  if (typed.length === 0 || typed.length > 60 || !/^\p{L}[\p{L} .'-]*$/u.test(typed)) return null;
  return { city: typed, served: false };
}

export const isServedCity = (city: string) => (SERVED_CITIES as readonly string[]).includes(city);

const toCanonical = (token: string): string => {
  const lookup = (t: string) =>
    (KNOWN_ALLERGENS as readonly string[]).includes(t) ? t : ALLERGEN_ALIASES[t];
  // Plurals: drop "es" or "s" only when what remains is a known allergen or alias.
  const candidates = [token, token.endsWith("es") ? token.slice(0, -2) : "", token.endsWith("s") ? token.slice(0, -1) : ""];
  for (const c of candidates) {
    const hit = c && lookup(c);
    if (hit) return hit;
  }
  return token;
};

// One entry can name several allergens: "dairy/lactose", "peanuts, cashews",
// "milk & eggs", "wheat and soy".
const ALLERGEN_SEPARATORS = /[/\\,;&+|]|\b(?:and|or)\b/i;

export const splitAllergens = (raw: string): string[] => raw.split(ALLERGEN_SEPARATORS);

// One allergen (after splitting). Unknown values are kept, but reduced to a harmless
// snake_case token, because these strings will later be shown to the model.
export function normaliseAllergen(raw: string): string {
  const token = raw
    .toLowerCase()
    .trim()
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return toCanonical(token).slice(0, MAX_ALLERGEN_LENGTH).replace(/_+$/, "");
}

// Splits, normalises, drops empties and dedupes: ["dairy/lactose", "Milk"] -> ["dairy"].
export function normaliseAllergens(raw: readonly string[]): string[] {
  return [...new Set(raw.flatMap(splitAllergens).map(normaliseAllergen).filter((a) => a.length > 0))];
}

// Rupees as a number or numeric string, positive, at most 2 decimals. Returns paise.
export function parseBudgetRupees(raw: number | string): number | null {
  const text = typeof raw === "number" ? (Number.isFinite(raw) ? String(raw) : "") : raw.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const rupees = Number(text);
  if (!(rupees > 0) || rupees > MAX_BUDGET_RUPEES) return null;
  return Math.round(rupees * 100);
}

// ---------- Zod schemas ----------

const dietSchema = z.enum(DIETS, { error: `must be one of: ${DIETS.join(", ")}` });

const citySchema = z.string({ error: "must be a string" }).transform((value, ctx) => {
  const result = normaliseCity(value);
  if (!result) {
    ctx.addIssue({
      code: "custom",
      message: `must be a city name (letters, spaces, . ' -, at most 60 characters). Served cities: ${SERVED_CITIES.join(", ")}`,
    });
    return z.NEVER;
  }
  return result.city;
});

const allergensSchema = z
  .array(z.string({ error: "each allergen must be a string" }), { error: "must be an array of strings" })
  .max(MAX_ALLERGENS, `at most ${MAX_ALLERGENS} items`)
  .transform(normaliseAllergens)
  .refine((list) => list.length <= MAX_ALLERGENS, `at most ${MAX_ALLERGENS} allergens after splitting combined entries`);

// undefined = not given, null = no budget (clears it on update).
const budgetSchema = z
  .union([z.number(), z.string(), z.null()], { error: "must be a positive number of rupees" })
  .transform((value, ctx) => {
    if (value === null) return null;
    const paise = parseBudgetRupees(value);
    if (paise === null) {
      ctx.addIssue({
        code: "custom",
        message: `must be a positive number of rupees with at most 2 decimals (max ${MAX_BUDGET_RUPEES})`,
      });
      return z.NEVER;
    }
    return paise;
  });

// The delivery address. The line is what the user types (house, street); it is stored and
// shown back, never parsed. The area must be one of the profile city's (src/eta.ts) and
// places the customer for ETAs. Both are required at sign-up and on every profile save
// (eval users and older accounts without one keep working until they save). Sign-up and
// the profile editor set it; no tool can.
export const MAX_ADDRESS_LINE = 200;
const addressLineSchema = z
  .string({ error: "must be a string" })
  .transform((s) => s.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim())
  .pipe(z.string().min(3, "must be at least 3 characters").max(MAX_ADDRESS_LINE, `must be at most ${MAX_ADDRESS_LINE} characters`));
export const AddressInput = z.strictObject(
  {
    line: addressLineSchema,
    area: z.string({ error: "must be one of the city's delivery areas" }).trim().min(1, "must be one of the city's delivery areas").max(60),
  },
  { error: "required: give a delivery address line and area" },
);
export type AddressValues = { addressLine: string | null; addressArea: string | null };

// The address for this city, with the area's canonical name, or an error message.
export function resolveAddress(city: string, a: z.output<typeof AddressInput>): AddressValues | string {
  const area = findArea(city, a.area);
  if (area) return { addressLine: a.line, addressArea: area };
  const known = Object.hasOwn(CITY_AREAS, city) ? Object.keys(CITY_AREAS[city as keyof typeof CITY_AREAS]) : [];
  return known.length ? `address.area: must be one of ${known.join(", ")} for ${city}` : `address.area: ${city} has no delivery areas`;
}

// A full address: a line and an area. Older accounts may have a line only.
export const hasAddress = (u: AddressValues) => Boolean(u.addressLine && u.addressArea);

export function addressResponse(u: { city: string; addressLine: string | null; addressArea: string | null }) {
  return {
    address: u.addressLine ? { line: u.addressLine, area: u.addressArea } : null,
    // What ETAs are measured from.
    eta_from: u.addressArea ? `${u.addressArea}, ${u.city}` : `${u.city} city centre`,
  };
}

export const profileFields = {
  diet: dietSchema,
  city: citySchema,
  allergens: allergensSchema.default([]),
  budget: budgetSchema.optional(),
};

// Full profile: eval token and register. Unknown keys (e.g. user_id) are stripped.
export const ProfileInput = z.object(profileFields);

// Partial update: any subset, but at least one field.
export const ProfilePatch = z
  .object({
    diet: dietSchema.optional(),
    city: citySchema.optional(),
    allergens: allergensSchema.optional(),
    budget: budgetSchema.optional(),
    // Required on a save when the profile has no address yet, or when the city changes.
    address: AddressInput.optional(),
  })
  .refine((p) => Object.values(p).some((v) => v !== undefined), {
    message: "give at least one of: diet, city, allergens, budget, address",
  });

export type ProfileValues = { diet: Diet; city: string; allergens: string[]; budgetPaise: number | null };

export function toProfileValues(p: z.output<typeof ProfileInput>): ProfileValues {
  return { diet: p.diet, city: p.city, allergens: p.allergens, budgetPaise: p.budget ?? null };
}

export function profileResponse(u: ProfileValues) {
  const rupees = (paise: number) => paise / 100;
  return {
    diet: u.diet,
    allergens: u.allergens,
    city: u.city,
    city_served: isServedCity(u.city),
    budget: u.budgetPaise === null ? null : rupees(u.budgetPaise),
    effective_budget: rupees(u.budgetPaise ?? DEFAULT_BUDGET_PAISE),
  };
}

// "city: must be …; budget: must be …" for a 400 message.
export function describeIssues(error: z.ZodError): string {
  return error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");
}
