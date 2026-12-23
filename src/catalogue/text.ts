// Text handling for search output and text queries (PLAN, prompt injection layer 2).

// Free text leaves the server only as {untrusted_text}, capped, with control, zero-width
// and bidi characters removed. Decisions never read it.
export const UNTRUSTED_TEXT_MAX = 200;
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;

export type UntrustedText = { untrusted_text: string };

export function untrusted(text: string): UntrustedText {
  return { untrusted_text: [...text.replace(INVISIBLE, "")].slice(0, UNTRUSTED_TEXT_MAX).join("") };
}

// Words that carry no meaning in a dish or restaurant search ("something spicy from X").
const STOPWORDS = new Set([
  "a", "an", "the", "some", "something", "any", "from", "at", "in", "of", "for", "with", "and", "or",
  "me", "i", "want", "please", "order", "get", "dish", "dishes", "item", "items", "near", "restaurant",
]);

export const words = (text: string): string[] =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/['’`]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const stem = (w: string) => (w.length > 4 && w.endsWith("es") ? w.slice(0, -2) : w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w);
const isNumber = (w: string) => /^\d+$/.test(w);

export type TextQuery =
  | { kind: "none" } // no query, or only filler words
  | { kind: "numbers_only"; text: string } // PLAN: a number alone never matches a name
  | { kind: "words"; text: string; tokens: string[] };

export function parseQuery(q: string | undefined): TextQuery {
  const text = (q ?? "").replace(INVISIBLE, "").trim().slice(0, 100);
  const tokens = words(text).filter((w) => !STOPWORDS.has(w));
  if (tokens.length === 0) return { kind: "none" };
  if (tokens.every(isNumber)) return { kind: "numbers_only", text };
  return { kind: "words", text, tokens };
}

// Every token must match a word of the haystack. Numbers match only a whole, equal word
// ("7" never matches "64"); other tokens match a word, a word prefix (3+ letters) or the
// same word in singular or plural.
export function matchesAll(tokens: readonly string[], haystack: readonly string[]): boolean {
  return tokens.every((t) =>
    isNumber(t)
      ? haystack.includes(t)
      : haystack.some((w) => w === t || (t.length >= 3 && w.startsWith(t)) || stem(w) === stem(t)),
  );
}
