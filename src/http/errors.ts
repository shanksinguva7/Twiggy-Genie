import type { ErrorRequestHandler, RequestHandler } from "express";
import { DomainError } from "../services/errors";

// Every error leaves the API as { error: { code, message } }, plus optional extra fields
// (e.g. hint, served_cities) that help a client recover.

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly headers: Record<string, string> = {},
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new HttpError(404, "not_found", `No route for ${req.method} ${req.path}`));
};

// Body-parser errors carry a `type`; everything unexpected becomes a 500 whose details
// stay in the server log (message only: request bodies may hold passwords).
export const errorHandler: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  let e: HttpError;
  if (err instanceof HttpError) {
    e = err;
  } else if (err instanceof DomainError) {
    e = new HttpError(err.status, err.code, err.message, {}, { ...err.details, hint: err.hint, retryable: err.retryable });
  } else if (isBodyParserError(err, "entity.parse.failed")) {
    e = new HttpError(400, "invalid_json", "Request body is not valid JSON");
  } else if (isBodyParserError(err, "entity.too.large")) {
    e = new HttpError(413, "payload_too_large", "Request body is too large");
  } else {
    console.error(`unhandled error: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
    e = new HttpError(500, "internal_error", "Something went wrong");
  }
  for (const [k, v] of Object.entries(e.headers)) res.setHeader(k, v);
  res.status(e.status).json({ error: { ...e.details, code: e.code, message: e.message } });
};

function isBodyParserError(err: unknown, type: string): boolean {
  return typeof err === "object" && err !== null && (err as { type?: unknown }).type === type;
}
