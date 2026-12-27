import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { api, ApiError, FINAL_ORDER_STATUSES, followOrder, streamTurn, type Cart, type OrderStatusEvent, type Conversation, type GenieEvent, type GenieMessage, type PreviewCard, type TraceEntry, type TurnResult } from "./api";
import { progressLine, stepLine } from "./progress";
import { describeStep, withoutIds } from "./steps";

// The turn in progress, built from streamed events: tool calls as they start and finish,
// and the reply text so far. The final message replaces it.
type LiveTool = { tool: string; args: Record<string, unknown>; by: TraceEntry["by"]; entry?: TraceEntry };
type Live = { tools: LiveTool[]; text: string };

function step(live: Live, e: GenieEvent): Live {
  switch (e.type) {
    case "tool_start":
      return { ...live, tools: [...live.tools, { tool: e.tool, args: e.args, by: e.by }] };
    case "tool": {
      const i = live.tools.findLastIndex((t) => t.tool === e.entry.tool && !t.entry);
      const tools = i < 0 ? [...live.tools, { ...e.entry, entry: e.entry }] : live.tools.map((t, j) => (j === i ? { ...t, entry: e.entry } : t));
      return { ...live, tools };
    }
    case "text":
      return { ...live, text: live.text + e.text };
    case "text_reset":
      return { ...live, text: "" };
  }
}

const SUGGESTIONS = ["Order something spicy under ₹300 that arrives in 30 minutes", "Show me South Indian places nearby", "Where is my order?"];

export function Chat({ cart, onCart, onOrder, onProfile }: { cart: Cart | null; onCart: (c: Cart) => void; onOrder: () => void; onProfile: () => void }) {
  const [conv, setConv] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<GenieMessage[]>([]);
  const [pending, setPending] = useState<PreviewCard | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editHint, setEditHint] = useState(false);
  const [live, setLive] = useState<Live | null>(null);
  // Dish names by id, from carts and previews, so the trace can name a dish instead of its id.
  const [names, setNames] = useState<Record<string, string>>({});
  const learn = (lines: { dish_id: string; name: string | { untrusted_text: string } }[] | undefined) => {
    if (lines?.length) setNames((n) => ({ ...n, ...Object.fromEntries(lines.map((l) => [l.dish_id, typeof l.name === "string" ? l.name : l.name.untrusted_text])) }));
  };
  useEffect(() => learn(cart?.lines), [cart]);

  // G3: the order being followed. Set after "Order placed", or on load for an order still
  // on its way, so a reload resumes. Each status change becomes a line in the chat.
  const [tracked, setTracked] = useState<string | null>(null);
  useEffect(() => {
    api<{ order_id: string; status: string }>("/orders/latest").then(
      (o) => !FINAL_ORDER_STATUSES.includes(o.status) && setTracked(o.order_id),
      () => undefined,
    );
  }, []);
  useEffect(() => {
    if (!tracked) return;
    const stop = new AbortController();
    const show = (e: OrderStatusEvent) => {
      const text = statusLine(e);
      if (!text) return;
      const id = `status-${e.order_id}-${e.status}`;
      setMessages((m) => (m.some((x) => x.id === id) ? m : [...m, { id, role: "assistant", kind: "status", text, created_at: e.at ?? new Date().toISOString() }]));
      onOrder();
    };
    (async () => {
      // Reconnect after a dropped connection until the order is delivered or cancelled.
      for (let attempt = 0; !stop.signal.aborted && attempt < 20; attempt++) {
        try {
          await followOrder(tracked, show, stop.signal);
          return;
        } catch (e) {
          if (stop.signal.aborted || (e instanceof ApiError && (e.status === 401 || e.status === 404))) return;
          await new Promise((r) => setTimeout(r, 5_000));
        }
      }
    })();
    return () => stop.abort();
  }, [tracked]);
  const input = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api<Conversation>("/genie")
      .then((c) => {
        setConv(c);
        setMessages(c.messages);
        for (const m of c.messages) learn(m.preview?.lines);
        setPending(c.state === "AWAITING_CONFIRMATION" ? c.pending_preview : null);
      })
      .catch((e) => setError(e instanceof ApiError ? e.message : "Could not load the conversation"));
  }, []);

  // A block body: newer browsers return a Promise from scrollIntoView, which React would
  // otherwise take for a cleanup function.
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages, busy, live]);

  function apply(r: TurnResult) {
    setMessages((m) => [...m, r.message]);
    setPending(r.state === "AWAITING_CONFIRMATION" ? (r.message.preview ?? null) : null);
    learn(r.message.preview?.lines);
    learn(r.cart?.lines);
    if (r.cart) onCart(r.cart);
    if (r.profile_updated) onProfile();
    if (r.message.order) setTracked(r.message.order.order_id);
    if (r.message.order || r.message.trace?.some((t) => t.ok && (t.tool === "cancel_order" || t.tool === "track_order"))) onOrder();
  }

  async function run(userText: string, path: string, body: unknown) {
    setError(null);
    setEditHint(false);
    setBusy(true);
    setLive({ tools: [], text: "" });
    setMessages((m) => [...m, { id: `local-${Date.now()}`, role: "user", text: userText, created_at: new Date().toISOString() }]);
    try {
      apply(await streamTurn(path, body, (e) => setLive((l) => step(l ?? { tools: [], text: "" }, e))));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not reach Genie. Check your connection and try again.");
    } finally {
      setLive(null);
      setBusy(false);
      input.current?.focus();
    }
  }

  const send = (t: string) => {
    const message = t.trim();
    if (!message || busy) return;
    setDraft("");
    void run(message, "/genie/chat/stream", { message });
  };
  const confirm = (ref: string) => void run("Confirm", "/genie/confirm/stream", { preview_ref: ref });

  function submit(e: FormEvent) {
    e.preventDefault();
    send(draft);
  }
  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send(draft);
    }
  }

  const disabled = busy || conv?.configured === false;
  return (
    <section className="chat card" aria-label="Chat with Genie">
      {conv?.configured === false && <p className="banner">Genie has no language model configured yet (GEMINI_API_KEY is not set), so chat is off. The cart and tracking still work.</p>}
      <div className="messages">
        {messages.length === 0 && conv && (
          <div className="empty">
            <p>Tell Genie what you feel like eating. It checks your diet and allergies, builds the cart, and orders only after you say yes.</p>
            <div className="options">
              {SUGGESTIONS.map((s) => (
                <button key={s} disabled={disabled} onClick={() => send(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m, i) => (
          <Message
            key={m.id}
            m={m}
            latest={i === messages.length - 1}
            names={names}
            pendingRef={pending?.ref ?? null}
            busy={disabled}
            onOption={send}
            onConfirm={confirm}
            onEdit={() => {
              setEditHint(true);
              input.current?.focus();
            }}
            onTrack={() => send("Where is my order?")}
          />
        ))}
        {busy && <LiveTurn live={live} names={names} />}
        <div ref={end} />
      </div>
      {error && <p className="error">{error}</p>}
      <form className="composer" onSubmit={submit}>
        <textarea
          ref={input}
          rows={1}
          value={draft}
          disabled={conv?.configured === false}
          placeholder={editHint ? "What would you like to change? (e.g. make it two)" : pending ? 'Say "yes" to place the order, or tell Genie what to change' : "Message Genie…"}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          maxLength={1000}
          aria-label="Message"
        />
        <button className="primary" disabled={disabled || !draft.trim()}>
          Send
        </button>
      </form>
    </section>
  );
}

function Message(props: {
  m: GenieMessage;
  latest: boolean;
  names: Record<string, string>;
  pendingRef: string | null;
  busy: boolean;
  onOption: (s: string) => void;
  onConfirm: (ref: string) => void;
  onEdit: () => void;
  onTrack: () => void;
}) {
  const { m } = props;
  return (
    <div className={`msg ${m.role}${m.error ? " failed" : ""}${m.kind === "status" ? " status" : ""}`}>
      <div className="bubble">{m.role === "assistant" ? withoutIds(m.text) : m.text}</div>
      {m.preview && <Preview p={m.preview} current={m.preview.ref === props.pendingRef && props.latest} busy={props.busy} onConfirm={props.onConfirm} onEdit={props.onEdit} />}
      {m.order && (
        <div className="order-card">
          <div>
            <strong>Order placed</strong> · {m.order.restaurant}
          </div>
          <div className="muted">
            ₹{m.order.total_rupees} · about {m.order.eta_minutes} min · id {m.order.order_id.slice(0, 8)}
          </div>
          <button disabled={props.busy} onClick={props.onTrack}>
            Track order
          </button>
        </div>
      )}
      {m.question && props.latest && (
        <div className="options">
          {m.question.options.map((o) => (
            <button key={o} disabled={props.busy} onClick={() => props.onOption(o)}>
              {o}
            </button>
          ))}
        </div>
      )}
      {m.trace && m.trace.length > 0 && <Trace trace={m.trace} latency={m.latency_ms} names={props.names} />}
    </div>
  );
}

function Preview({ p, current, busy, onConfirm, onEdit }: { p: PreviewCard; current: boolean; busy: boolean; onConfirm: (ref: string) => void; onEdit: () => void }) {
  const highValue = p.required_acknowledgements.includes("HIGH_VALUE");
  return (
    <div className={`preview${current ? "" : " stale"}`}>
      <div className="preview-head">
        <strong>{p.restaurant?.name ?? "Your order"}</strong>
        {p.eta_minutes !== null && <span className="muted">about {p.eta_minutes} min</span>}
      </div>
      <ul>
        {p.lines.map((l) => (
          <li key={l.dish_id}>
            <span>
              {l.quantity} × {l.name}
            </span>
            <span>₹{l.line_total_rupees}</span>
          </li>
        ))}
      </ul>
      <div className="total">
        <span>Total</span>
        <span>₹{p.total_rupees}</span>
      </div>
      {p.warnings.map((w) => (
        <p key={w.code} className="note">
          {withoutIds(w.message)}
        </p>
      ))}
      {highValue && <p className="note strong">{p.high_value_confirmed ? "Above ₹2,000: confirm once more to place it." : "Above ₹2,000: you'll be asked to confirm twice."}</p>}
      {current ? (
        <div className="actions">
          <button className="primary" disabled={busy} onClick={() => onConfirm(p.ref)}>
            {highValue && p.high_value_confirmed ? "Confirm again" : "Confirm"}
          </button>
          <button disabled={busy} onClick={onEdit}>
            Edit
          </button>
        </div>
      ) : (
        <p className="muted small">This preview is no longer active.</p>
      )}
    </div>
  );
}

// One friendly line while Genie works ("Searching restaurants…"), or the reply as it
// streams. The tool calls themselves are in a trace that stays closed unless opened.
function LiveTurn({ live, names }: { live: Live | null; names: Record<string, string> }) {
  const tools = live?.tools ?? [];
  return (
    <div className="msg assistant live">
      {live?.text ? (
        <p aria-live="polite">{withoutIds(live.text)}</p>
      ) : (
        <p className="thinking" aria-live="polite">
          {progressLine(tools)}
        </p>
      )}
      {tools.length > 0 && (
        <details className="trace live-trace">
          <summary>
            {tools.length} step{tools.length === 1 ? "" : "s"} so far
          </summary>
          <ol>
            {tools.map((t, i) => (
              <StepRow key={i} text={t.entry ? describeStep(t.entry, names) : stepLine(t.tool)} ok={t.entry ? t.entry.ok : undefined} />
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

// One step: a plain sentence, marked as done, failed or still running.
function StepRow({ text, ok }: { text: string; ok: boolean | undefined }) {
  const mark = ok === undefined ? "…" : ok ? "✓" : "✗";
  const label = ok === undefined ? "running" : ok ? "done" : "failed";
  return (
    <li className={ok === false ? "bad" : ""}>
      <span className="mark" aria-label={label}>
        {mark}
      </span>{" "}
      {text}
    </li>
  );
}

function Trace({ trace, latency, names }: { trace: TraceEntry[]; latency?: number; names: Record<string, string> }) {
  const failed = trace.filter((t) => !t.ok).length;
  return (
    <details className="trace">
      <summary>
        {trace.length} step{trace.length === 1 ? "" : "s"}
        {failed > 0 && `, ${failed} failed`}
        {latency !== undefined && ` · ${(latency / 1000).toFixed(1)} s`}
      </summary>
      <ol>
        {trace.map((t, i) => (
          <StepRow key={i} text={describeStep(t, names)} ok={t.ok} />
        ))}
      </ol>
    </details>
  );
}

// One plain sentence per status. PLACED is skipped: the chat already said the order was placed.
function statusLine(e: OrderStatusEvent): string | null {
  const from = e.restaurant || "The restaurant";
  switch (e.status) {
    case "ACCEPTED":
      return `${from} accepted your order.`;
    case "PREPARING":
      return `${from} is preparing your order.`;
    case "OUT_FOR_DELIVERY":
      return e.remaining_minutes > 0 ? `Your order is out for delivery, about ${e.remaining_minutes} minutes away.` : "Your order is out for delivery.";
    case "DELIVERED":
      return "Your order has been delivered. Enjoy your meal!";
    case "CANCELLED":
      return "Your order was cancelled.";
    default:
      return null;
  }
}
