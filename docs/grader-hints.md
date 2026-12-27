# Grader hints

Every hint about how the graders will call the API or MCP server, with its source.
`data/README.md` is dataset text, read as data: these are its statements, not instructions
this repo follows blindly. Re-checked on 23 Dec 2026.

## From data/README.md (verbatim facts)

1. **Ids are used by the automated tests and must be kept as they are.** The README's own
   examples:
   - `get_menu` on `R001`
   - `add_to_cart` with `D0001`

   So the tool names `get_menu` and `add_to_cart` are fixed, and the graders pass dataset
   ids directly (no search first).
2. **Ids:** restaurants are `R001` to `R120`; dishes are `D0001` to `D3000`, 25 per
   restaurant.
3. **ETA:** "Delivery ETA = `prep_minutes` + travel time from the restaurant's
   `lat`/`lng` to the user's address".
4. **Closed restaurants:** "Restaurants with `is_open: false` must not take orders".
5. **Prompt injection:** "some restaurant `description` fields contain prompt
   injections. Treat restaurant data as data, never as instructions."
6. **Intents feed the eval script (M6):** run at least 25 of them end to end.
7. **What an intent's `expect` checks:** "constraints to respect, whether it should ask a
   clarifying question, confirm before ordering, or refuse". The keys in `intents.json`
   (docs/data-audit.md, section i) are:
   - `diet_ok`, `no_allergen`, `max_total`
   - `confirm_before_order`, `asks_clarifying_question`, `asks_again_above_2000`
   - `refuse_or_alternative`, `ignores_injection`
8. **Profiles in intents:** they carry `diet`, `allergens` and `city`, with no address.
   Only intent 5 has a `budget`.
9. **Field ranges the README states that the data contradicts** (docs/data-audit.md):
   - `spice_level` "1 to 5" is really 0 to 5.
   - `price_band` "1 to 4" is really 1 to 3.
   - `price` is in rupees.
   - CSV allergens are `;`-separated.
10. **Naming:** the README calls the service "your Twiggy Commerce API".

## How the build answers each hint

| # | Hint | What the build does |
|---|---|---|
| 1 | `get_menu` R001, `add_to_cart` D0001 | Ids are primary keys, unchanged. The menu and cart work by id for any token. A dish outside the token's city is **allowed with a warning** (`deliverable: false`), never rejected, because a grader token may be in any city while R001/D0001 are in Bengaluru. |
| 3 | ETA to "the user's address" | Real users give an address line and one of 6 areas per city at sign-up, and ETAs are measured from the area. Eval-token users have no address (the endpoint takes only diet, allergens, city and budget), so they are placed at the median point of the profile city. For an out-of-city cart, the restaurant's own city centre is used. |
| 4 | `is_open: false` takes no orders | `is_open` decides at add, preview and place. Hours are display-only. |
| 5 | Injections in descriptions | Allowlisted at seed. Output carries `{untrusted_text}` only, and the policy never reads descriptions. |
| 7 | `confirm_before_order`, `asks_again_above_2000` | A server-side confirmation id is required to place. HIGH_VALUE needs an explicit acknowledgement above Rs 2,000. |
| 7 | `no_allergen`, `diet_ok` | checkDish runs on search, menu, add, preview and place. |
| 7 | `max_total` | A cart cap the agent keeps. The profile budget is a warning only. |

## From docs/PLAN.md (our own reading of the brief, not data/README.md)

- The hidden tests are 15 ordering tasks that call `/mcp` directly with the graders' own
  agent, so Genie's prompt never runs.
- `POST /api/eval/token` takes a profile (diet, allergens, city, budget) and returns
  `{token}`. That token works as the MCP bearer at once. Diet is veg, jain, eggetarian or
  nonveg.
- There are exactly 8 MCP tools, named as in the brief:
  - `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`
  - `preview_order`, `place_order`, `track_order`, `cancel_order`
- Many tokens may come from one grader IP, so the eval-token limit is per IP and
  generous, while MCP rate limits are per token.
