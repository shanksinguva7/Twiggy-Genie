import type { RequestHandler } from "express";
import { HttpError } from "./errors";

// Fixed-window, in-memory, keyed by req.ip (so it follows the app's trust proxy
// setting). All counters reset together at each window boundary, so memory stays bounded.
export function rateLimit(opts: { limit: number; windowMs: number; now?: () => number }): RequestHandler {
  const { limit, windowMs, now = Date.now } = opts;
  let windowStart = -Infinity;
  let counts = new Map<string, number>();
  return (req, res, next) => {
    const t = now();
    if (t - windowStart >= windowMs) {
      windowStart = t - (t % windowMs);
      counts = new Map();
    }
    const key = req.ip ?? "unknown";
    const used = (counts.get(key) ?? 0) + 1;
    counts.set(key, used);
    res.setHeader("RateLimit-Limit", String(limit));
    res.setHeader("RateLimit-Remaining", String(Math.max(0, limit - used)));
    if (used > limit) {
      const retryAfter = Math.max(1, Math.ceil((windowStart + windowMs - t) / 1000));
      return next(new HttpError(429, "rate_limited", `Too many requests; retry in ${retryAfter}s`, { "Retry-After": String(retryAfter) }));
    }
    next();
  };
}
