import { createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { confirmations } from "../db/schema";
import type { Ack } from "../policy";
import { buildCartView, etaOut, loadCartState, loadProfile, lockCart, summariseCart, violationsOut, type CartView } from "./cart";
import type { ServiceContext } from "./context";
import { DomainError, errorCodeForViolations } from "./errors";

// Preview and confirmation (PLAN "Confirmation"): a server-issued, random, single-use id,
// bound to the user, the exact cart and its total, valid for 10 minutes.

export const CONFIRMATION_TTL_MS = 10 * 60 * 1000;
const CONFIRMATION_RE = /^cnf_[A-Za-z0-9_-]{43}$/;

export const generateConfirmationId = () => `cnf_${randomBytes(32).toString("base64url")}`;
export const hashConfirmationId = (id: string) => createHash("sha256").update(id, "utf8").digest("hex");
export const isWellFormedConfirmationId = (id: string) => CONFIRMATION_RE.test(id);

export type Preview = Omit<CartView, "ok" | "violations"> & {
  confirmation_id: string;
  expires_at: string;
  required_acknowledgements: Ack[];
};

// Any previous ACTIVE confirmation is retired first (SUPERSEDED), whether or not this
// preview succeeds. A cart with violations gets no id: the violations come back as the
// error. Warnings (over budget, out of city, unknown allergen) never block.
export async function previewOrder(ctx: ServiceContext, userId: string): Promise<Preview> {
  const outcome = await ctx.db.transaction(async (tx) => {
    const profile = await loadProfile(tx, userId);
    await lockCart(tx, userId);
    await tx
      .update(confirmations)
      .set({ status: "SUPERSEDED" })
      .where(and(eq(confirmations.userId, userId), eq(confirmations.status, "ACTIVE")));

    const state = await loadCartState(tx, userId);
    if (state.lines.length === 0) return { error: new DomainError("CART_EMPTY", "The cart is empty") };
    const summary = summariseCart(profile, state);
    if (!summary.check.ok) {
      const codes = summary.check.violations.map((v) => v.code);
      return {
        error: new DomainError(errorCodeForViolations(codes), `The cart can't be ordered: ${summary.check.violations.map((v) => v.message).join("; ")}`, {
          violations: violationsOut(summary.check.violations),
        }),
      };
    }

    const confirmationId = generateConfirmationId();
    const now = ctx.clock();
    const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS);
    await tx.insert(confirmations).values({
      idHash: hashConfirmationId(confirmationId),
      userId,
      cartHash: summary.hash,
      totalPaise: summary.check.totalPaise,
      requiredAcks: summary.check.requiredAcks,
      createdAt: now,
      expiresAt,
    });
    const { ok: _ok, violations: _violations, ...view } = buildCartView(profile, state);
    return { preview: { ...view, eta: etaOut(summary.eta), confirmation_id: confirmationId, expires_at: expiresAt.toISOString() } };
  });
  if ("error" in outcome) throw outcome.error;
  return outcome.preview;
}
