// What Genie's replies may say, checked in code after the model has written them.

// Pairing. Some dishes are a meal on their own; a curry is usually eaten with rice or
// bread. That is general food knowledge, not dataset data, so it only steers what Genie
// offers: a side is offered from the cart's own restaurant and added only if picked.
const COMPLETE_MEAL =
  /\b(?:biryani|dosa|chole bhature|thali|combo|meal|pulao|fried rice|noodles|khichdi|pav bhaji|idli|uttapam|vada pav|wrap|roll|burger|pizza|sandwich|bowl|platter)\b/i;
const CURRY =
  /\b(?:curry|makhani|makhanwala|korma|kadai|kadhai|do pyaza|butter chicken|butter masala|tikka masala|chana masala|dal|rajma|chole|kofta|saag|palak|vindaloo|gravy|keema|bhuna)\b/i;

export type MealKind = "complete" | "curry" | null;
export const mealKind = (name: string): MealKind => (COMPLETE_MEAL.test(name) ? "complete" : CURRY.test(name) ? "curry" : null);

export function pairingHint(name: string): string | undefined {
  const kind = mealKind(name);
  if (kind === "complete") return "This is a complete meal: don't suggest a side.";
  if (kind === "curry")
    return "A curry is usually eaten with rice or bread (general knowledge, not from the data). Before the preview, ask once whether the user wants a side: read this restaurant's menu with get_menu and offer only sides it lists (for example Jeera Rice or Naan) with offer_dishes. Add one only if the user picks it.";
  return undefined;
}

// Asking to place an order is only right while a preview is on screen.
const PLACE_QUESTION =
  /\b(?:shall|should|can|may)\s+i\s+(?:go ahead and\s+)?(?:place|confirm|order)\b|\b(?:would|do)\s+you\s+(?:like|want)\s+(?:me\s+)?to\s+(?:place|confirm)\b|\b(?:place|confirm)\s+(?:this|the|your)\s+order\b|\bready\s+to\s+(?:place|order)\b|\bsay\s+["']?yes\b|\border\s+kar\s+(?:du|doon|dein)\b/i;
const sentences = (text: string) => text.split(/(?<=[.!?])\s+/);

export const asksToPlace = (text: string) => PLACE_QUESTION.test(text);

export function withoutPlaceQuestion(text: string): string {
  return sentences(text)
    .filter((s) => !PLACE_QUESTION.test(s))
    .join(" ")
    .trim();
}

// Plain text for the chat: the UI shows replies as text, so markdown would show as raw
// asterisks. Field names from tool results ("veg_type: veg") become words.
export function plainText(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_m, a, b) => a ?? b)
    .replace(/(^|[\s(])\*(?!\s)([^*\n]+?)\*(?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/^\s*[*-]\s+/gm, "• ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*/g, "")
    .replace(/\bveg[_ ]?type\s*[:=]?\s*(veg|egg|non-?veg)\b/gi, (_m, v: string) => (/^non/i.test(v) ? "non-veg" : v.toLowerCase()))
    .replace(/\bspice[_ ]level\s*[:=]?\s*(\d)\b/gi, "spice $1 of 5")
    .replace(/\bjain[_ ]friendly\s*[:=]?\s*true\b/gi, "Jain-friendly")
    .replace(/\b(?:price_rupees|eta_min(?:utes)?|prep_minutes)\b/gi, (m) => (m.toLowerCase().startsWith("price") ? "price" : m.toLowerCase().startsWith("prep") ? "prep time" : "ETA"))
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

// Streamed text, a sentence at a time, cleaned like the final reply: plain text, and no
// "place this order?" unless a preview exists. The final message replaces the streamed
// text, so a sentence this lets through that the final reply drops only flickers.
export function sentenceStream(emit: (text: string) => void, previewShown: () => boolean) {
  let buffer = "";
  let sent = false;
  const out = (raw: string) => {
    const t = plainText(raw);
    if (!t || (asksToPlace(t) && !previewShown())) return;
    emit(sent ? ` ${t}` : t);
    sent = true;
  };
  return {
    push(delta: string) {
      buffer += delta;
      const parts = buffer.split(/(?<=[.!?])\s+/);
      buffer = parts.pop() ?? "";
      for (const p of parts) out(p);
    },
    flush() {
      if (buffer.trim()) out(buffer);
      buffer = "";
    },
    started: () => sent || buffer.trim() !== "",
    reset() {
      buffer = "";
      sent = false;
    },
  };
}
