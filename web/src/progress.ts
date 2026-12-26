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

// The first call of a turn is Genie's own cart check, which says nothing useful on its own.
export function progressLine(tools: { tool: string; by: string }[]): string {
  const last = tools.at(-1);
  if (!last || (tools.length === 1 && last.by === "genie" && last.tool === "view_cart")) return THINKING;
  return LINES[last.tool] ?? THINKING;
}
