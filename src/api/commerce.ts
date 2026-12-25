import type { Request, Router } from "express";
import { z } from "zod";
import type { Auth } from "../auth/tokens";
import { HttpError } from "../http/errors";
import { describeIssues } from "../profile";
import { addToCart, clearCart, getCart, MAX_NOTE_LENGTH, MAX_QUANTITY, removeFromCart, setCartItemQuantity } from "../services/cart";
import { placeOrder, previewOrder } from "../services/checkout";
import type { ServiceContext } from "../services/context";
import { cancelOrder, trackOrder } from "../services/orders";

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

export function registerCommerceRoutes(router: Router, deps: () => { ctx: ServiceContext; auth: Auth }) {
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

  router.post("/orders/:id/cancel", async (req: Request<{ id: string }>, res) => {
    const { ctx, userId } = await userOf(req);
    res.json(await cancelOrder(ctx, userId, req.params.id));
  });
}
