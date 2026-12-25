import { useCallback, useEffect, useState } from "react";
import { api, ApiError, text, type Cart, type Order } from "./api";

const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const label = (s: string) => s.replace(/_/g, " ").toLowerCase();

export function CartPanel({ cart, orderVersion }: { cart: Cart | null; orderVersion: number }) {
  const [order, setOrder] = useState<Order | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setOrder(await api<Order>("/orders/latest"));
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setOrder(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, orderVersion]);

  return (
    <aside className="side">
      <section className="card">
        <h2>Cart</h2>
        {!cart || cart.lines.length === 0 ? (
          <p className="muted">Empty. Ask Genie for something to eat.</p>
        ) : (
          <>
            <p className="muted">{text(cart.restaurant?.name)}</p>
            <ul className="lines">
              {cart.lines.map((l) => (
                <li key={l.dish_id}>
                  <span>
                    {l.quantity} × {text(l.name)}
                  </span>
                  <span>₹{l.line_total_rupees}</span>
                </li>
              ))}
            </ul>
            <div className="total">
              <span>Total</span>
              <span>₹{cart.total_rupees}</span>
            </div>
            {cart.eta && <p className="muted small">About {cart.eta.minutes} min to deliver</p>}
            {cart.warnings.map((w) => (
              <p key={w.code} className="note">
                {w.message}
              </p>
            ))}
          </>
        )}
      </section>
      <section className="card">
        <div className="head">
          <h2>Latest order</h2>
          <button className="link" disabled={loading} onClick={() => void refresh()}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
        {!order ? (
          <p className="muted">No orders yet.</p>
        ) : (
          <>
            <p>
              <strong>{text(order.restaurant.name)}</strong> · ₹{order.total_rupees}
            </p>
            {order.status === "CANCELLED" ? (
              <p className="note">Cancelled</p>
            ) : (
              <ol className="steps">
                {STEPS.map((s) => {
                  const reached = order.history.some((h) => h.status === s);
                  return (
                    <li key={s} className={reached ? (s === order.status ? "now" : "done") : ""}>
                      {label(s)}
                    </li>
                  );
                })}
              </ol>
            )}
            {order.status !== "DELIVERED" && order.status !== "CANCELLED" && <p className="muted small">About {order.remaining_minutes} min left</p>}
          </>
        )}
      </section>
    </aside>
  );
}
