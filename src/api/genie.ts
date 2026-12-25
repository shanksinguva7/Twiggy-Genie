import type { Request, Router } from "express";
import { z } from "zod";
import { bearerToken, type Auth } from "../auth/tokens";
import { MAX_MESSAGE_LENGTH, type Genie } from "../genie/agent";
import { HttpError } from "../http/errors";
import { describeIssues } from "../profile";

// Genie's chat API (no streaming yet): one JSON response per turn. The user comes from the
// bearer token, which Genie forwards to /mcp for its tool calls.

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
