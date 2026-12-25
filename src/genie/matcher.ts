// The deterministic confirmation matcher (PLAN "Confirmation is a state machine in code").
// Only consulted while a preview is AWAITING_CONFIRMATION. The whole message must be a
// yes: anything with an extra request ("yes but make it two"), a question, a negation or
// a hedge ("hmm ok maybe") is not confirmed, and the preview is discarded instead.
// A bare "ok" is deliberately not enough.

const PHRASES = new Set([
  // English
  "yes", "y", "yeah", "yea", "yep", "yup", "sure", "confirm", "confirmed", "i confirm",
  "place it", "place order", "place the order", "place my order", "go ahead", "go for it",
  "do it", "order it", "sounds good", "looks good", "perfect", "ok go ahead", "okay go ahead",
  "ok place it", "okay place it", "ok confirm", "okay confirm",
  // Hinglish
  "haan", "haan ji", "ha", "han", "haa", "ji haan", "kar do", "order kar do", "haan kar do",
  "theek hai", "thik hai", "theek hai kar do", "chalo", "chalo kar do", "bhej do",
  // emoji
  "👍", "✅",
]);

// Polite words that may surround a yes without changing it, and words that may lead one
// ("yes, place it", "ok go ahead").
const FILLER = new Set(["please", "pls", "plz", "ji", "now", "thanks", "thank", "you"]);
const LEADERS = new Set(["yes", "ok", "okay"]);

export function isConfirmation(message: string): boolean {
  if (message.length > 60) return false;
  const raw = message.trim().toLowerCase();
  // A question is never a yes ("yes?").
  if (!raw || raw.endsWith("?")) return false;
  const text = raw.replace(/[.!,;:]+/g, " ").replace(/\s+/g, " ").trim();
  if (PHRASES.has(text)) return true;
  const words = text.split(" ").filter((w) => !FILLER.has(w));
  if (words.length === 0) return false;
  if (PHRASES.has(words.join(" "))) return true;
  return LEADERS.has(words[0]!) && words.length > 1 && PHRASES.has(words.slice(1).join(" "));
}
