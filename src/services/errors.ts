import type { ViolationCode } from "../policy";

// Every error a commerce service can raise. HTTP turns these into
// { error: { code, message, hint, retryable, ...details } }; the MCP tools will use the
// same code, hint and retryable flag. Messages and details carry ids, never dataset text.
export const ERROR_CATALOGUE = {
  NOT_FOUND: { status: 404, retryable: false, hint: "Use an id from search_restaurants, get_menu, view_cart or track_order (e.g. restaurant R001, dish D0001)" },
  CITY_NOT_SERVED: { status: 422, retryable: false, hint: "The profile city is not served. Change the profile city to one of served_cities, then search again" },
  QUANTITY_LIMIT: { status: 400, retryable: false, hint: "Quantities are whole numbers from 1 to 10 per dish (set 0 to remove)" },
  CART_RESTAURANT_MISMATCH: { status: 409, retryable: false, hint: "A cart holds dishes from one restaurant. Remove those lines, or add again with replace_cart: true to start a new cart" },
  ALLERGEN_CONFLICT: { status: 409, retryable: false, hint: "This dish contains one of the user's allergens. Pick one of the alternatives or search again" },
  DIET_CONFLICT: { status: 409, retryable: false, hint: "This dish does not fit the user's diet. Pick one of the alternatives or search again" },
  DISH_UNAVAILABLE: { status: 409, retryable: false, hint: "This dish's allergen or diet data is incomplete, so it can't be ordered for this user. Pick another dish" },
  RESTAURANT_CLOSED: { status: 409, retryable: false, hint: "The restaurant is not taking orders. Search for an open restaurant" },
  CART_EMPTY: { status: 409, retryable: false, hint: "Add a dish with add_to_cart first" },
  CONFIRMATION_REQUIRED: { status: 400, retryable: false, hint: "Call preview_order first and pass its confirmation_id" },
  CONFIRMATION_INVALID: { status: 404, retryable: false, hint: "That confirmation id is unknown. Call preview_order for a new one" },
  CONFIRMATION_EXPIRED: { status: 410, retryable: false, hint: "Confirmation ids last 10 minutes. Call preview_order again and confirm with the user" },
  CONFIRMATION_USED: { status: 409, retryable: false, hint: "This confirmation already placed an order (see order_id). Use track_order instead of placing again" },
  CONFIRMATION_STALE: { status: 409, retryable: false, hint: "The cart changed (or a newer preview exists) since this confirmation. Call preview_order again and confirm with the user" },
  ACK_REQUIRED: { status: 409, retryable: false, hint: "The total is above Rs 2,000. Ask the user to confirm again, then pass acknowledgements: [\"HIGH_VALUE\"]" },
  CANCEL_NOT_ALLOWED: { status: 409, retryable: false, hint: "Orders can be cancelled only while PLACED or ACCEPTED" },
} as const;

export type ErrorCode = keyof typeof ERROR_CATALOGUE;

export class DomainError extends Error {
  override name = "DomainError";
  readonly hint: string;
  readonly status: number;
  readonly retryable: boolean;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    const entry = ERROR_CATALOGUE[code];
    this.hint = entry.hint;
    this.status = entry.status;
    this.retryable = entry.retryable;
  }
}

// One error code per blocked dish, by severity; every violation travels in details.
const VIOLATION_ERRORS: ReadonlyArray<[ViolationCode, ErrorCode]> = [
  ["ALLERGEN", "ALLERGEN_CONFLICT"],
  ["DIET", "DIET_CONFLICT"],
  ["MISSING_DATA", "DISH_UNAVAILABLE"],
  ["CLOSED", "RESTAURANT_CLOSED"],
];

export function errorCodeForViolations(codes: readonly ViolationCode[]): ErrorCode {
  return VIOLATION_ERRORS.find(([v]) => codes.includes(v))?.[1] ?? "DISH_UNAVAILABLE";
}
