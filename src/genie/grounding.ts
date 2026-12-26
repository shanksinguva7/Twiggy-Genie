import { updateLimits } from "./limits";

// Genie may suggest only what a search returned. Every word of an ask_user option must come
// from a dish, restaurant or cuisine in this conversation's search and menu results, or be
// a neutral word ("something else", "less spicy", "keep one portion"). An option that sets
// or changes a limit ("Raise my limit to Rs 200") is a choice about the request, not a
// suggestion, so it passes too.

export type GroundingSource = { name: string; restaurant_name?: string; cuisine?: string };

const NEUTRAL = new Set(
  (
    "a an the and or of in for from with without at to on by me my it its is as just only any some " +
    "something else other another different instead more less show see try give keep stay change go back none no yes ok thanks please " +
    "dish dishes food meal item items option options one two three portion portions plate plates order cart same this that these those " +
    "mild medium spicy hot cheaper cheapest faster fastest quick quickest popular top rated best light near nearby open now"
  ).split(" "),
);

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
// "dosas" -> "dosa", "dishes" -> "dish", so plurals match either way.
const stems = (w: string) => [w, w.endsWith("es") ? w.slice(0, -2) : "", w.endsWith("s") ? w.slice(0, -1) : ""].filter((x) => x.length > 1);

export function vocabulary(seen: readonly GroundingSource[]): Set<string> {
  const v = new Set<string>();
  for (const d of seen) for (const w of words([d.name, d.restaurant_name ?? "", d.cuisine ?? ""].join(" "))) for (const s of stems(w)) v.add(s);
  return v;
}

// updateLimits returns its input unchanged when the text states no limit.
const NO_LIMITS = {};
const isLimitChoice = (option: string) => updateLimits(NO_LIMITS, option) !== NO_LIMITS || /\b(?:limit|budget)\b/i.test(option);

// The options that suggest something no search returned.
export function ungrounded(options: readonly string[], vocab: ReadonlySet<string>): string[] {
  return options.filter((o) => !isLimitChoice(o) && words(o).some((w) => !NEUTRAL.has(w) && !stems(w).some((s) => vocab.has(s))));
}
