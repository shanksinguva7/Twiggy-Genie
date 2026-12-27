import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { Request } from "express";
import type { Db } from "../db/client";
import { withReadRetry } from "../db/retry";
import { apiTokens, users } from "../db/schema";
import { HttpError } from "../http/errors";

// Bearer tokens: "twg_" + 32 random bytes in base64url. Only the SHA-256 hex is stored.
// The user always comes from the token, never from a body, query or path.

export type Clock = () => Date;
export const systemClock: Clock = () => new Date();

export const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_RE = /^twg_[A-Za-z0-9_-]{43}$/;

export const generateToken = () => `twg_${randomBytes(32).toString("base64url")}`;
export const hashToken = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
export const isWellFormedToken = (token: string) => TOKEN_RE.test(token);

// Everything about a user except the password hash.
export const userColumns = {
  id: users.id,
  email: users.email,
  diet: users.diet,
  allergens: users.allergens,
  city: users.city,
  budgetPaise: users.budgetPaise,
  addressLine: users.addressLine,
  addressArea: users.addressArea,
  isEval: users.isEval,
  createdAt: users.createdAt,
};
export type AuthUser = Omit<typeof users.$inferSelect, "passwordHash">;

const unauthorized = (message: string, invalidToken: boolean) =>
  new HttpError(401, invalidToken ? "invalid_token" : "unauthorized", message, {
    "WWW-Authenticate": invalidToken ? 'Bearer realm="twiggy", error="invalid_token"' : 'Bearer realm="twiggy"',
  });

// Returns the raw token from "Authorization: Bearer <token>", or throws a 401.
export function bearerToken(req: Pick<Request, "get">): string {
  const header = req.get("authorization");
  if (!header) throw unauthorized("Missing bearer token", false);
  const match = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header);
  if (!match?.[1]) throw unauthorized("Authorization header must be 'Bearer <token>'", true);
  if (!isWellFormedToken(match[1])) throw unauthorized("Token is invalid, expired or revoked", true);
  return match[1];
}

export function createAuth({ db, clock = systemClock }: { db: Db; clock?: Clock }) {
  return {
    // Issues a token for userId. Pass a transaction to issue it atomically with the user.
    async issueToken(userId: string, executor: Pick<Db, "insert"> = db): Promise<string> {
      const token = generateToken();
      await executor.insert(apiTokens).values({
        userId,
        tokenHash: hashToken(token),
        expiresAt: new Date(clock().getTime() + TOKEN_TTL_MS),
      });
      return token;
    },

    // The authenticated user, or a 401 with WWW-Authenticate: Bearer.
    // Expiry and revocation are checked on every lookup against the injected clock.
    async authenticate(req: Pick<Request, "get">): Promise<AuthUser> {
      const token = bearerToken(req);
      // A plain read, so safe to retry on a transient connection failure.
      const [user] = await withReadRetry(() =>
        db
          .select(userColumns)
          .from(apiTokens)
          .innerJoin(users, eq(users.id, apiTokens.userId))
          .where(and(eq(apiTokens.tokenHash, hashToken(token)), gt(apiTokens.expiresAt, clock()), isNull(apiTokens.revokedAt)))
          .limit(1),
      );
      if (!user) throw unauthorized("Token is invalid, expired or revoked", true);
      return user;
    },

    // Logout: revokes the request's own token (only that one), so it gets a 401 from now on.
    // A token that is already invalid, expired or revoked is a 401, like any other call.
    async revoke(req: Pick<Request, "get">): Promise<void> {
      const token = bearerToken(req);
      const revoked = await db
        .update(apiTokens)
        .set({ revokedAt: clock() })
        .where(and(eq(apiTokens.tokenHash, hashToken(token)), gt(apiTokens.expiresAt, clock()), isNull(apiTokens.revokedAt)))
        .returning({ id: apiTokens.id });
      if (revoked.length === 0) throw unauthorized("Token is invalid, expired or revoked", true);
    },
  };
}

export type Auth = ReturnType<typeof createAuth>;
