import type { Request, Response, Router } from "express";
import { z } from "zod";
import { bearerToken, type Auth } from "../auth/tokens";
import { MAX_MESSAGE_LENGTH, type Emit, type Genie, type TurnResult } from "../genie/agent";
import { HttpError } from "../http/errors";
import { describeIssues } from "../profile";

// Genie's chat API. The user comes from the bearer token, which Genie forwards to /mcp for
// its tool calls. /genie/chat and /genie/confirm answer with one JSON TurnResult; their
// /stream twins answer with server-sent events while the turn runs (tool_start, tool,
// text, text_reset), then "done" with that same TurnResult. Both run the same turn code,
// so the confirmation flow and every guardrail are identical.

const ChatBody = z.strictObject({
  message: z.string({ error: "is required" }).trim().min(1, "must not be empty").max(MAX_MESSAGE_LENGTH, `must be at most ${MAX_MESSAGE_LENGTH} characters`),
});
const ConfirmBody = z.strictObject({ preview_ref: z.string({ error: "is required" }).min(1).max(64) });
const EmptyBody = z.strictObject({});

function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new HttpError(400, "invalid_request", describeIssues(r.error));
  return r.data;
}

const PING_MS = 15_000;

// Runs a turn as server-sent events. Headers go out with the first event, so an error
// before that (401, 409 genie_busy, 503) is still a normal JSON error response.
async function streamTurn(res: Response, run: (emit: Emit) => Promise<TurnResult>) {
  let open = false;
  const send = (event: string, data: unknown) => {
    if (!open) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
      open = true;
    }
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  // Keeps proxies from closing a quiet connection while the model thinks.
  const ping = setInterval(() => open && !res.writableEnded && res.write(": ping\n\n"), PING_MS);
  try {
    const result = await run((e) => send(e.type, e));
    send("done", result);
    res.end();
  } catch (err) {
    if (!open) throw err;
    const e = err instanceof HttpError ? { code: err.code, message: err.message } : { code: "internal_error", message: "Something went wrong" };
    if (!(err instanceof HttpError)) console.error("genie stream failed:", err);
    send("error", { error: e });
    res.end();
  } finally {
    clearInterval(ping);
  }
}

export function registerGenieRoutes(router: Router, deps: () => { auth: Auth; genie: Genie | undefined; modelId: string | undefined }) {
  const userOf = async (req: Request) => {
    const { auth, genie } = deps();
    if (!genie) throw new HttpError(503, "genie_unavailable", "Genie is not configured");
    const user = await auth.authenticate(req);
    return { genie, user, token: bearerToken(req) };
  };

  router.get("/genie", async (req, res) => {
    const { genie, user } = await userOf(req);
    res.json({ configured: genie.configured, model: genie.configured ? (deps().modelId ?? null) : null, ...(await genie.conversation(user.id)) });
  });

  router.post("/genie/chat", async (req, res) => {
    const { genie, user, token } = await userOf(req);
    const { message } = parseBody(ChatBody, req.body);
    res.json(await genie.chat(user, token, message));
  });

  router.post("/genie/chat/stream", async (req, res) => {
    const { genie, user, token } = await userOf(req);
    const { message } = parseBody(ChatBody, req.body);
    await streamTurn(res, (emit) => genie.chat(user, token, message, emit));
  });

  router.post("/genie/confirm/stream", async (req, res) => {
    const { genie, user, token } = await userOf(req);
    const { preview_ref } = parseBody(ConfirmBody, req.body);
    await streamTurn(res, (emit) => genie.confirm(user, token, preview_ref, emit));
  });

  router.post("/genie/confirm", async (req, res) => {
    const { genie, user, token } = await userOf(req);
    const { preview_ref } = parseBody(ConfirmBody, req.body);
    res.json(await genie.confirm(user, token, preview_ref));
  });

  router.post("/genie/reset", async (req, res) => {
    const { genie, user } = await userOf(req);
    parseBody(EmptyBody, req.body);
    await genie.reset(user.id);
    res.status(204).end();
  });
}
