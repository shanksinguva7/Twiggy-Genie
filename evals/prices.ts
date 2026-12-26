// Gemini paid-tier prices, USD per 1M tokens, standard (non-batch) text, output including
// thinking tokens. From Google's pricing page (aistudio.google.com/docs/pricing), read on
// 26 Dec 2026. The eval runs on the free tier, which costs nothing, so the reported cost is
// what the same tokens would cost on the paid tier.
export const PRICES_USD_PER_MTOK: Record<string, { input: number; output: number }> = {
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  // These two rates double on 1 Jan 2027.
  "gemini-3.6-flash": { input: 0.75, output: 3.75 },
  "gemini-3.8-flash": { input: 0.75, output: 3.75 },
};

// Null when the model has no price entry, so the report says "unknown" instead of $0.
export function costUsd(model: string, tokens: { input: number; output: number }): number | null {
  const p = PRICES_USD_PER_MTOK[model];
  if (!p) return null;
  return (tokens.input * p.input + tokens.output * p.output) / 1_000_000;
}
