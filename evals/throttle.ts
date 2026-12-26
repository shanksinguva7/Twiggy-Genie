import { wrapLanguageModel, type LanguageModel } from "ai";

type WrappableModel = Parameters<typeof wrapLanguageModel>[0]["model"];

const WINDOW_MS = 60_000;

// At most `rpm` model requests in any 60 s window, shared by every turn in the run. After a
// 429 every request also waits out a cool-down, so the AI SDK's own retries land after it.
// `waitedMs` is the total time spent waiting, which the runner subtracts from turn latency.
export function createThrottle(
  rpm: number,
  { coolDownMs = 30_000, now = () => Date.now(), sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } = {},
) {
  const sent: number[] = [];
  let blockedUntil = 0;
  let waitedMs = 0;
  let requests = 0;
  let queue: Promise<void> = Promise.resolve();

  const next = async () => {
    for (;;) {
      const t = now();
      while (sent.length && sent[0]! <= t - WINDOW_MS) sent.shift();
      const wait = Math.max(blockedUntil - t, sent.length < rpm ? 0 : sent[0]! + WINDOW_MS - t);
      if (wait <= 0) {
        sent.push(t);
        requests++;
        return;
      }
      waitedMs += wait;
      await sleep(wait);
    }
  };

  return {
    // Resolves when this request may go out. Callers are served in order.
    acquire(): Promise<void> {
      const turn = queue.then(next);
      queue = turn.catch(() => {});
      return turn;
    },
    coolDown() {
      blockedUntil = Math.max(blockedUntil, now() + coolDownMs);
    },
    get waitedMs() {
      return waitedMs;
    },
    get requests() {
      return requests;
    },
  };
}

export type Throttle = ReturnType<typeof createThrottle>;

// The model with every request (retries included) passing through the throttle.
export function throttled(model: LanguageModel, throttle: Throttle): LanguageModel {
  return wrapLanguageModel({
    // A provider model object, never a bare model-id string, in this runner.
    model: model as WrappableModel,
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate }) => {
        await throttle.acquire();
        try {
          return await doGenerate();
        } catch (err) {
          if ((err as { statusCode?: number }).statusCode === 429) throttle.coolDown();
          throw err;
        }
      },
      // Genie streams; a 429 surfaces when the stream is opened.
      wrapStream: async ({ doStream }) => {
        await throttle.acquire();
        try {
          return await doStream();
        } catch (err) {
          if ((err as { statusCode?: number }).statusCode === 429) throttle.coolDown();
          throw err;
        }
      },
    },
  });
}
