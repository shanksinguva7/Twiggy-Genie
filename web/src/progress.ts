// The one friendly line the chat shows while Genie works, from the latest tool call. Tool
// names and arguments stay in the collapsed trace.

const LINES: Record<string, string> = {
  search_restaurants: "Searching restaurants…",
  get_menu: "Reading the menu…",
  add_to_cart: "Updating your cart…",
  view_cart: "Checking your cart…",
  preview_order: "Preparing your order summary…",
  place_order: "Placing your order…",
  track_order: "Checking on your order…",
  cancel_order: "Cancelling your order…",
  offer_dishes: "Picking options for you…",
  ask_user: "Writing a question for you…",
};

export const THINKING = "Genie is thinking…";

// Genie's own cart checks (at the start and end of every turn) say nothing useful, so the
// line follows the latest other call.
export function progressLine(tools: { tool: string; by: string }[]): string {
  const last = tools.findLast((t) => !(t.by === "genie" && t.tool === "view_cart"));
  return (last && LINES[last.tool]) ?? THINKING;
}

// The line for one step while it runs ("Searching restaurants…").
export const stepLine = (tool: string) => LINES[tool] ?? "Working…";
