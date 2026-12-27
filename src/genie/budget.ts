import { parseBudgetRupees } from "../profile";

// "Change my budget to 800": a request to save a new default budget on the profile, read in
// code from the user's own message. "Under 300" or "my budget is 300" is a limit for the
// current order only (limits.ts), and so is a change "for this order".

const AMOUNT = String.raw`(?:rs\.?|₹|inr)?\s*((?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d{1,2})?)\s*(?:rs|rupees?|inr|\/-)?`;
// "change / set / update / make / raise / lower my (default) budget (to) 800".
const SET_BUDGET = new RegExp(
  String.raw`\b(?:change|set|update|make|raise|increase|lower|reduce|bump|put)\s+(?:my\s+|the\s+)?(?:default\s+|profile\s+|usual\s+)?budget\s+(?:up\s+|down\s+)?(?:to|as|at|=)?\s*${AMOUNT}`,
  "i",
);
// "(mera) budget (ko) 800 kar do".
const SET_BUDGET_HINGLISH = new RegExp(String.raw`\b(?:(?:mera|my)\s+)?budget\s+(?:ko\s+)?${AMOUNT}\s*(?:kar\s*do|kardo|karo|kar\s*dijiye|kijiye)\b`, "i");
const NEGATED = /\b(?:don'?t|do not|never|not|mat|nahi|nahin)\b/i;
const THIS_ORDER_ONLY = /\b(?:for|on)\s+(?:this|the)\s+(?:order|one|meal)\b|\b(?:this time|just now|for now|for today|only today|is order ke liye)\b/i;

export type BudgetChange = { phrase: string; paise: number | null };

// The new default budget the message asks for (paise, or null when the amount isn't a valid
// budget), with the matched phrase; null when the message doesn't ask to change it.
export function budgetChange(text: string): BudgetChange | null {
  const m = SET_BUDGET.exec(text) ?? SET_BUDGET_HINGLISH.exec(text);
  if (!m || NEGATED.test(text) || THIS_ORDER_ONLY.test(text)) return null;
  return { phrase: m[0], paise: parseBudgetRupees(m[1]!.replace(/,/g, "")) };
}

const FILLER = new Set([
  "please", "pls", "plz", "now", "and", "just", "can", "could", "you", "kindly", "thanks", "thank", "hey", "genie", "ji", "ok", "okay", "also",
  "rs", "rupees", "rupee", "inr",
]);

// True when the message asks for nothing but the budget change.
export function nothingButBudget(text: string, change: BudgetChange): boolean {
  const rest = text.replace(change.phrase, " ").toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  return rest.every((w) => FILLER.has(w));
}
