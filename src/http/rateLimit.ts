import type { Request, RequestHandler } from "express";
import { HttpError } from "./errors";

// Fixed-window, in-memory, keyed by req.ip by default (so it follows the app's trust proxy
// setting) or by opts.key (e.g. per user on /mcp). All counters reset together at each
// window boundary, so memory stays bounded.
export function rateLimit(opts: { limit: number; windowMs: number; now?: () => number; key?: (req: Request) => string }): RequestHandler {
  const { limit, windowMs, now = Date.now, key: keyOf = (req) => clientKey(req.ip) } = opts;
  let windowStart = -Infinity;
  let counts = new Map<string, number>();
  return (req, res, next) => {
    const t = now();
    if (t - windowStart >= windowMs) {
      windowStart = t - (t % windowMs);
      counts = new Map();
    }
    const key = keyOf(req);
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

// Some proxies (Azure App Service is reported to) write "ip:port" into X-Forwarded-For. Drop the
// port so one client keeps one bucket across connections instead of a fresh one per socket.
export function clientKey(ip: string | undefined): string {
  if (!ip) return "unknown";
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(ip);
  if (v4) return v4[1]!;
  const v6 = /^\[([0-9a-fA-F:.]+)\]:\d+$/.exec(ip);
  if (v6) return v6[1]!;
  return ip;
}
