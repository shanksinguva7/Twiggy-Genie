import type { Request, Router } from "express";
import { z } from "zod";
import type { Auth } from "../auth/tokens";
import { HttpError } from "../http/errors";
import { describeIssues } from "../profile";
import { addToCart, clearCart, getCart, MAX_NOTE_LENGTH, MAX_QUANTITY, removeFromCart, setCartItemQuantity } from "../services/cart";
import { placeOrder, previewOrder } from "../services/checkout";
import type { ServiceContext } from "../services/context";
import { cancelOrder, trackOrder, type TrackedOrder } from "../services/orders";

// Cart, preview, place, track and cancel over HTTP: thin wrappers over src/services.
// The user always comes from the bearer token; bodies are strict, so a user_id (or any
// other unknown key) is a 400, never silently used or ignored.

const Quantity = z.number({ error: "must be a number" }).int("must be a whole number");
const AddItemBody = z
  .strictObject({
    dish_id: z.string({ error: "is required" }).min(1).max(20),
    quantity: Quantity,
    mode: z.enum(["add", "set"]).optional(),
    replace_cart: z.boolean().optional(),
    note: z.string().max(MAX_NOTE_LENGTH).nullable().optional(),
  })
  .superRefine((b, ctx) => {
    const min = b.mode === "set" ? 0 : 1;
    if (b.quantity < min || b.quantity > MAX_QUANTITY) {
      ctx.addIssue({ code: "custom", path: ["quantity"], message: `must be from ${min} to ${MAX_QUANTITY}` });
    }
  });
const SetQuantityBody = z.strictObject({ quantity: Quantity.min(0, "must be from 0 to 10").max(MAX_QUANTITY, "must be from 0 to 10") });
const PlaceBody = z.strictObject({
  confirmation_id: z.string({ error: "must be a string" }).max(200).nullable().optional(),
  acknowledgements: z.array(z.string().max(40)).max(10).nullable().optional(),
});
const EmptyBody = z.strictObject({});

function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new HttpError(400, "invalid_request", describeIssues(r.error));
  return r.data;
}

// G3: how often the order stream re-reads the order (the simulated status is computed on
// read, so a read is what moves it), and how often it sends a heartbeat comment.
export type OrderStreamTiming = { pollMs: number; heartbeatMs: number };
export const ORDER_STREAM_TIMING: OrderStreamTiming = { pollMs: 3_000, heartbeatMs: 15_000 };
const FINAL_STATUSES = new Set(["DELIVERED", "CANCELLED"]);

// What the chat shows for one status: no ids beyond the order's own.
function statusEvent(o: TrackedOrder, step: { status: string; at: string }) {
  const name = o.restaurant.name as unknown;
  return {
    order_id: o.order_id,
    status: step.status,
    restaurant: name && typeof name === "object" && "untrusted_text" in name ? String((name as { untrusted_text: unknown }).untrusted_text) : String(name ?? ""),
    at: step.at,
    remaining_minutes: o.remaining_minutes,
    expected_delivery_at: o.expected_delivery_at,
  };
}

export function registerCommerceRoutes(router: Router, deps: () => { ctx: ServiceContext; auth: Auth }, timing: OrderStreamTiming = ORDER_STREAM_TIMING) {
  const userOf = async (req: Request) => {
    const { ctx, auth } = deps();
    return { ctx, userId: (await auth.authenticate(req)).id };
  };

  router.get("/cart", async (req, res) => {
    const { ctx, userId } = await userOf(req);
    res.json(await getCart(ctx, userId));
  });

  router.post("/cart/items", async (req, res) => {
    const { ctx, userId } = await userOf(req);
    const b = parseBody(AddItemBody, req.body);
    res.json(await addToCart(ctx, userId, { dishId: b.dish_id, quantity: b.quantity, mode: b.mode, replaceCart: b.replace_cart, note: b.note }));
  });

  router.patch("/cart/items/:dishId", async (req: Request<{ dishId: string }>, res) => {
    const { ctx, userId } = await userOf(req);
    const b = parseBody(SetQuantityBody, req.body);
    res.json(await setCartItemQuantity(ctx, userId, req.params.dishId, b.quantity));
  });

  router.delete("/cart/items/:dishId", async (req: Request<{ dishId: string }>, res) => {
    const { ctx, userId } = await userOf(req);
    res.json(await removeFromCart(ctx, userId, req.params.dishId));
  });

  router.delete("/cart", async (req, res) => {
    const { ctx, userId } = await userOf(req);
    res.json(await clearCart(ctx, userId));
  });

  router.post("/cart/preview", async (req, res) => {
    const { ctx, userId } = await userOf(req);
    parseBody(EmptyBody, req.body);
    res.json(await previewOrder(ctx, userId));
  });

  router.post("/orders", async (req, res) => {
    const { ctx, userId } = await userOf(req);
    const b = parseBody(PlaceBody, req.body);
    const placed = await placeOrder(ctx, userId, { confirmationId: b.confirmation_id, acknowledgements: b.acknowledgements });
    // 201 only when this call created the order; a replay of a used id is 200.
    res.status(placed.idempotent_replay ? 200 : 201).json(placed);
  });

  router.get("/orders/latest", async (req, res) => {
    const { ctx, userId } = await userOf(req);
    res.json(await trackOrder(ctx, userId));
  });

  router.get("/orders/:id", async (req: Request<{ id: string }>, res) => {
    const { ctx, userId } = await userOf(req);
    res.json(await trackOrder(ctx, userId, req.params.id));
  });

  // G3 live tracking: server-sent events with each status change of the user's own order.
  // The token comes in the Authorization header (never the URL), like every other call.
  // The first event is the current status, so a reloaded page resumes; it ends after
  // DELIVERED or CANCELLED, or when the client goes away. No model is involved.
  router.get("/orders/:id/events", async (req: Request<{ id: string }>, res) => {
    const { ctx, userId } = await userOf(req);
    // Another user's order (or an unknown id) is a plain NOT_FOUND, before any stream starts.
    const first = await trackOrder(ctx, userId, req.params.id);
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    res.flushHeaders();
    const sent = new Set<string>();
    let closed = false;
    let reading = false;
    const send = (event: string, data: unknown) => !closed && res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const stop = () => {
      if (closed) return;
      closed = true;
      clearInterval(poll);
      clearInterval(beat);
      res.end();
    };
    // Every status reached and not sent yet, in order, so a jump of the clock skips none.
    // A reloaded page gets the history again and shows only what it hasn't shown.
    const push = (o: TrackedOrder) => {
      const steps = o.history.length ? o.history : [{ status: o.status, at: o.placed_at }];
      for (const step of steps) {
        if (sent.has(step.status)) continue;
        sent.add(step.status);
        send("status", statusEvent(o, step));
      }
      if (FINAL_STATUSES.has(o.status)) {
        send("end", { status: o.status });
        stop();
      }
    };
    const poll = setInterval(async () => {
      if (reading || closed) return;
      reading = true;
      try {
        push(await trackOrder(ctx, userId, req.params.id));
      } catch {
        send("error", { message: "Tracking stopped. Reload the page to resume." });
        stop();
      } finally {
        reading = false;
      }
    }, timing.pollMs);
    const beat = setInterval(() => !closed && res.write(": heartbeat\n\n"), timing.heartbeatMs);
    req.on("close", stop);
    push(first);
  });

  router.post("/orders/:id/cancel", async (req: Request<{ id: string }>, res) => {
    const { ctx, userId } = await userOf(req);
    res.json(await cancelOrder(ctx, userId, req.params.id));
  });
}
