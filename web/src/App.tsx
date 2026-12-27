import { useCallback, useEffect, useState } from "react";
import { api, ApiError, getToken, setToken, type Cart, type Me } from "./api";
import { Auth } from "./Auth";
import { CartPanel } from "./CartPanel";
import { Chat } from "./Chat";
import { ProfileForm } from "./Profile";

export function App() {
  const [token, setTok] = useState<string | null>(() => getToken());
  const [me, setMe] = useState<Me | null>(null);
  const [cart, setCart] = useState<Cart | null>(null);
  const [orderVersion, setOrderVersion] = useState(0);
  const [editingProfile, setEditingProfile] = useState(false);

  const signIn = (t: string) => {
    setToken(t);
    setTok(t);
  };
  const signOut = useCallback(() => {
    setToken(null);
    setTok(null);
    setMe(null);
    setCart(null);
  }, []);

  useEffect(() => {
    if (!token) return;
    api<Me>("/me")
      .then(setMe)
      .catch((e) => e instanceof ApiError && e.status === 401 && signOut());
    api<Cart>("/cart").then(setCart, () => undefined);
  }, [token, signOut]);

  if (!token) return <Auth onToken={signIn} />;
  if (!me) return <div className="loading">Loading…</div>;

  const p = me.profile;
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          Twiggy <span>Genie</span>
        </div>
        <div className="who">
          <span className="chip">{p.diet}</span>
          <span className="chip">{p.city}</span>
          {p.allergens.length > 0 && <span className="chip warn">no {p.allergens.join(", ")}</span>}
          <span className="chip">budget ₹{p.effective_budget}</span>
          <button className="link" onClick={() => setEditingProfile((v) => !v)}>
            {editingProfile ? "Close profile" : "Profile"}
          </button>
          <button
            className="link"
            onClick={() => {
              // Revoke first, with the token still set; sign out here whatever the answer.
              api("/auth/logout", { method: "POST" }).catch(() => undefined).finally(signOut);
            }}
          >
            Log out
          </button>
        </div>
      </header>
      {editingProfile && (
        <ProfileForm
          profile={p}
          onSaved={(m) => {
            setMe(m);
            setEditingProfile(false);
          }}
        />
      )}
      <main className="layout">
        <Chat cart={cart} onCart={setCart} onOrder={() => setOrderVersion((v) => v + 1)} onProfile={() => api<Me>("/me").then(setMe, () => undefined)} />
        <CartPanel cart={cart} orderVersion={orderVersion} />
      </main>
    </div>
  );
}
