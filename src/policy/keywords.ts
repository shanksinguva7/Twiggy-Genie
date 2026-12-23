// Second-layer name checks (PLAN: "scan the dish name as a second layer"; fail closed when
// a name contradicts the structured data). Names can only ADD a block, never lift one.
// The lists are ingredient words, not dish inference ("pav" or "brownie" are not gluten
// words), and a test checks they never contradict the dataset's structured fields.
// Restaurant and dish descriptions are never read anywhere in the policy.

export const ALLERGEN_NAME_WORDS: Readonly<Record<string, readonly string[]>> = {
  peanut: ["peanut", "groundnut", "moongphali"],
  tree_nut: ["cashew", "kaju", "almond", "badam", "walnut", "pista", "pistachio", "nut"],
  dairy: ["paneer", "milk", "cheese", "butter", "ghee", "curd", "dahi", "cream", "malai", "lassi", "raita", "kheer", "khoa", "khoya"],
  gluten: ["wheat", "atta", "maida", "naan", "roti", "paratha", "bread", "pasta", "noodle", "seitan"],
  soy: ["soy", "soya", "tofu", "edamame"],
  egg: ["egg", "omelette", "omelet", "anda"],
  shellfish: ["prawn", "shrimp", "crab", "lobster", "jhinga"],
};

// Blocks veg, jain and eggetarian users.
export const MEAT_NAME_WORDS: readonly string[] = [
  "chicken", "mutton", "lamb", "goat", "beef", "pork", "bacon", "ham", "meat", "keema", "kheema",
  "gosht", "murgh", "fish", "machli", "macchi", "prawn", "shrimp", "crab", "lobster", "jhinga",
  "squid", "seafood", "tuna", "salmon",
];

// Blocks veg and jain users.
export const EGG_NAME_WORDS: readonly string[] = ["egg", "omelette", "omelet", "anda"];

// Blocks jain users (no onion, garlic or root vegetables; the audit checked these words).
export const JAIN_EXCLUDED_NAME_WORDS: readonly string[] = ["onion", "garlic", "potato", "aloo", "pyaaz", "pyaz", "lahsun", "lehsun"];

const B = "\\b";
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whole words, case-insensitive, with an optional plural ending.
export function wordsPattern(words: readonly string[]): RegExp {
  return new RegExp(`${B}(?:${words.map(escape).join("|")})(?:s|es)?${B}`, "i");
}

// For an allergen outside the dataset's vocabulary (already a sanitised [a-z0-9_] token):
// match it as a phrase, trying the singular too ("mushrooms" also finds "Mushroom").
// Tokens under 3 characters are too vague to match and are only warned about.
export function phrasePattern(token: string): RegExp | null {
  const words = token.split("_").filter(Boolean);
  const last = words.pop();
  if (!last || token.replace(/_/g, "").length < 3) return null;
  const stems = [...new Set([last, last.replace(/s$/, ""), last.replace(/es$/, "")])].filter((s) => s.length >= 3);
  const head = words.map(escape).join("[\\s-]+");
  const tail = `(?:${stems.map(escape).join("|")})(?:s|es)?`;
  return new RegExp(`${B}${head ? `${head}[\\s-]+` : ""}${tail}${B}`, "i");
}
