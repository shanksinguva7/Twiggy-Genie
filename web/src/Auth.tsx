import { useState, type FormEvent } from "react";
import { AddressFields, addressBody } from "./Address";
import { api, ApiError, CITIES, DIETS, type Diet } from "./api";

export function Auth({ onToken }: { onToken: (token: string) => void }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [diet, setDiet] = useState<Diet>("veg");
  const [city, setCity] = useState("Bengaluru");
  const [allergens, setAllergens] = useState("");
  const [budget, setBudget] = useState("500");
  const [line, setLine] = useState("");
  const [area, setArea] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const body =
        mode === "login"
          ? { email, password }
          : { email, password, diet, city, allergens: splitList(allergens), ...(budget.trim() && { budget: Number(budget) }), ...(line.trim() && { address: addressBody(line, area) }) };
      const { token } = await api<{ token: string }>(mode === "login" ? "/auth/login" : "/auth/register", { body, token: null });
      onToken(token);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not reach the server");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <form className="card auth-card" onSubmit={submit}>
        <h1>
          Twiggy <span>Genie</span>
        </h1>
        <p className="muted">Order food by chatting. Your diet and allergies are checked on every step.</p>
        <div className="tabs" role="tablist">
          <button type="button" role="tab" aria-selected={mode === "login"} className={mode === "login" ? "on" : ""} onClick={() => setMode("login")}>
            Log in
          </button>
          <button type="button" role="tab" aria-selected={mode === "register"} className={mode === "register" ? "on" : ""} onClick={() => setMode("register")}>
            Sign up
          </button>
        </div>
        <label>
          Email
          <input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password
          <input type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} required minLength={mode === "register" ? 8 : undefined} value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {mode === "register" && (
          <>
            <div className="row">
              <label>
                Diet
                <select value={diet} onChange={(e) => setDiet(e.target.value as Diet)}>
                  {DIETS.map((d) => (
                    <option key={d}>{d}</option>
                  ))}
                </select>
              </label>
              <label>
                City
                <select value={city} onChange={(e) => setCity(e.target.value)}>
                  {CITIES.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              Allergies <span className="muted">(comma separated, e.g. peanut, dairy)</span>
              <input value={allergens} onChange={(e) => setAllergens(e.target.value)} />
            </label>
            <label>
              Budget per order (₹)
              <input type="number" min={1} value={budget} onChange={(e) => setBudget(e.target.value)} />
            </label>
            <AddressFields city={city} line={line} area={area} onLine={setLine} onArea={setArea} />
          </>
        )}
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy}>
          {busy ? "Please wait…" : mode === "login" ? "Log in" : "Create account"}
        </button>
      </form>
    </div>
  );
}

export function splitList(s: string): string[] {
  return s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}
