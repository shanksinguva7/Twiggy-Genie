import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { createAuth, systemClock, userColumns, type AuthUser, type Clock } from "../auth/tokens";
import type { Db } from "../db/client";
import { withReadRetry } from "../db/retry";
import { users } from "../db/schema";
import { HttpError } from "../http/errors";
import { rateLimit } from "../http/rateLimit";
import { CITY_AREAS } from "../eta";
import { AddressInput, addressResponse, describeIssues, hasAddress, profileFields, ProfileInput, ProfilePatch, profileResponse, resolveAddress, toProfileValues, type AddressValues } from "../profile";
import { DEFAULT_SIM_SPEED } from "../services/simulator";
import { registerCatalogueRoutes } from "./catalogue";
import { registerCommerceRoutes, type OrderStreamTiming } from "./commerce";
import { createGenie, type GenieDeps } from "../genie/agent";
import { registerGenieRoutes } from "./genie";

export type ApiDeps = {
  db?: Db;
  clock?: Clock;
  evalTokenLimit?: { limit: number; windowMs: number };
  // Order lifecycle speed (SIM_SPEED).
  simSpeed?: number;
  // Genie's model and MCP endpoint. Without genie, its routes answer 503.
  genie?: Omit<GenieDeps, "db">;
  // Live order tracking (G3): how often the stream re-reads the order, and the heartbeat.
  orderStream?: OrderStreamTiming;
};

const BCRYPT_COST = 10;

const Email = z.preprocess(
  (v) => (typeof v === "string" ? v.trim().toLowerCase() : v),
  z.email({ error: "must be a valid email address" }).max(254),
);
const Password = z
  .string({ error: "must be a string" })
  .min(8, "must be at least 8 characters")
  .refine((p) => Buffer.byteLength(p, "utf8") <= 72, "must be at most 72 bytes");

const RegisterBody = z.object({ email: Email, password: Password, ...profileFields, address: AddressInput });
const LoginBody = z.object({ email: z.string({ error: "is required" }), password: z.string({ error: "is required" }) });

function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new HttpError(400, "invalid_request", describeIssues(r.error));
  return r.data;
}

const invalidCredentials = () =>
  new HttpError(401, "invalid_credentials", "Email or password is incorrect", { "WWW-Authenticate": 'Bearer realm="twiggy"' });

function isUniqueViolation(err: unknown, constraint: string): boolean {
  for (let e: unknown = err; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
    const pg = e as { code?: unknown; constraint?: unknown };
    if (pg.code === "23505") return pg.constraint === constraint;
  }
  return false;
}

const meResponse = (u: AuthUser) => ({
  id: u.id,
  email: u.email,
  is_eval: u.isEval,
  created_at: u.createdAt.toISOString(),
  profile: { ...profileResponse(u), ...addressResponse(u) },
});

// The address checked against the profile's city; a 400 when its area isn't one of the city's.
function addressFor(city: string, address: z.output<typeof AddressInput>): AddressValues {
  const r = resolveAddress(city, address);
  if (typeof r === "string") throw new HttpError(400, "invalid_request", r);
  return r;
}

// Compared against when the email is unknown, so a failed login costs the same either way.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= bcrypt.hash(randomBytes(16).toString("hex"), BCRYPT_COST));

export function apiRouter({ db, clock = systemClock, evalTokenLimit = { limit: 600, windowMs: 60_000 }, simSpeed = DEFAULT_SIM_SPEED, genie: genieDeps, orderStream }: ApiDeps): Router {
  const router = Router();
  const auth = db ? createAuth({ db, clock }) : undefined;
  const genie = db && genieDeps ? createGenie({ db, ...genieDeps }) : undefined;
  const deps = () => {
    if (!db || !auth) throw new HttpError(503, "service_unavailable", "Database is not configured");
    return { db, auth };
  };

  // Grader contract: a profile in, a fresh eval user out, {"token": "..."} only. Public by design.
  router.post("/eval/token", rateLimit(evalTokenLimit), async (req, res) => {
    const profile = parseBody(ProfileInput, req.body);
    const { db, auth } = deps();
    const token = await db.transaction(async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({ ...toProfileValues(profile), isEval: true })
        .returning({ id: users.id });
      return auth.issueToken(user!.id, tx);
    });
    res.status(200).json({ token });
  });

  router.post("/auth/register", async (req, res) => {
    const body = parseBody(RegisterBody, req.body);
    const address = addressFor(body.city, body.address);
    const { db, auth } = deps();
    const passwordHash = await bcrypt.hash(body.password, BCRYPT_COST);
    try {
      const token = await db.transaction(async (tx) => {
        const [user] = await tx
          .insert(users)
          .values({ ...toProfileValues(body), ...address, email: body.email, passwordHash })
          .returning({ id: users.id });
        return auth.issueToken(user!.id, tx);
      });
      res.status(201).json({ token });
    } catch (err) {
      if (isUniqueViolation(err, "users_email_unique")) {
        throw new HttpError(409, "email_taken", "An account with this email already exists");
      }
      throw err;
    }
  });

  // One answer for unknown email, eval user (no password) and wrong password.
  router.post("/auth/login", async (req, res) => {
    const body = parseBody(LoginBody, req.body);
    const { db, auth } = deps();
    const [user] = await withReadRetry(() =>
      db
        .select({ id: users.id, passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.email, body.email.trim().toLowerCase()))
        .limit(1),
    );
    const ok = await bcrypt.compare(body.password, user?.passwordHash ?? (await getDummyHash()));
    if (!user?.passwordHash || !ok) throw invalidCredentials();
    res.status(200).json({ token: await auth.issueToken(user.id) });
  });

  // Revokes the caller's token. Other tokens of the same user keep working.
  router.post("/auth/logout", async (req, res) => {
    await deps().auth.revoke(req);
    res.status(204).end();
  });

  // The delivery areas per city, for the sign-up form and the profile editor. Public.
  router.get("/areas", (_req, res) => {
    res.json({ areas: Object.fromEntries(Object.entries(CITY_AREAS).map(([city, areas]) => [city, Object.keys(areas)])) });
  });

  router.get("/me", async (req, res) => {
    const user = await deps().auth.authenticate(req);
    res.json(meResponse(user));
  });

  // Partial update of the caller's own profile; the user id comes only from the token.
  router.put("/me/profile", async (req, res) => {
    const { db, auth } = deps();
    const user = await auth.authenticate(req);
    const patch = parseBody(ProfilePatch, req.body);
    // Every save needs a full address. An address belongs to its city, so a new city needs a new one.
    const city = patch.city ?? user.city;
    if (!patch.address && !hasAddress(user)) {
      throw new HttpError(400, "invalid_request", "address: required: add a delivery address line and area to save your profile");
    }
    if (!patch.address && city !== user.city) {
      throw new HttpError(400, "invalid_request", `address: required: give a delivery address in ${city} when you change the city`);
    }
    const address = patch.address ? addressFor(city, patch.address) : undefined;
    const [updated] = await db
      .update(users)
      .set({
        ...(patch.diet !== undefined && { diet: patch.diet }),
        ...(patch.city !== undefined && { city: patch.city }),
        ...(patch.allergens !== undefined && { allergens: patch.allergens }),
        ...(patch.budget !== undefined && { budgetPaise: patch.budget }),
        ...address,
      })
      .where(eq(users.id, user.id))
      .returning(userColumns);
    res.json(meResponse(updated!));
  });

  const serviceDeps = () => {
    const { db, auth } = deps();
    return { ctx: { db, clock, simSpeed }, auth };
  };
  registerCatalogueRoutes(router, serviceDeps);
  registerCommerceRoutes(router, serviceDeps, orderStream);
  registerGenieRoutes(router, () => ({ auth: deps().auth, genie, modelId: genieDeps?.modelId }));

  return router;
}
