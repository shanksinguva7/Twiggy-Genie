import { useState, type FormEvent } from "react";
import { api, ApiError, CITIES, DIETS, type Diet, type Me, type Profile } from "./api";
import { AddressFields, addressBody } from "./Address";
import { splitList } from "./Auth";

export function ProfileForm({ profile, onSaved }: { profile: Profile; onSaved: (me: Me) => void }) {
  const [diet, setDiet] = useState<Diet>(profile.diet);
  const [city, setCity] = useState(profile.city);
  const [allergens, setAllergens] = useState(profile.allergens.join(", "));
  const [budget, setBudget] = useState(profile.budget === null ? "" : String(profile.budget));
  const [line, setLine] = useState(profile.address?.line ?? "");
  const [area, setArea] = useState(profile.address?.area ?? "");
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const body = { diet, city, allergens: splitList(allergens), budget: budget.trim() ? Number(budget) : null, address: addressBody(line, area) };
      onSaved(await api<Me>("/me/profile", { method: "PUT", body }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save");
    }
  }

  return (
    <form className="card profile" onSubmit={submit}>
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
            {[...new Set([city, ...CITIES])].map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label>
          Allergies
          <input value={allergens} onChange={(e) => setAllergens(e.target.value)} placeholder="peanut, dairy" />
        </label>
        <label>
          Budget (₹)
          <input type="number" min={1} value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="500" />
        </label>
      </div>
      <AddressFields city={city} line={line} area={area} onLine={setLine} onArea={setArea} />
      <p className="muted small">
        Delivery times are measured from {profile.eta_from}.{!profile.address?.area && " Add your delivery address and area to save your profile."}
      </p>
      {error && <p className="error">{error}</p>}
      <button className="primary">Save profile</button>
    </form>
  );
}
