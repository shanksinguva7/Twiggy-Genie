import { useEffect, useState } from "react";
import { api } from "./api";

// The delivery address fields: a free-text line and the city's area, which ETAs are
// measured from. Both are required at sign-up and on every profile save.

let areasOnce: Promise<Record<string, string[]>> | undefined;
const loadAreas = () => (areasOnce ??= api<{ areas: Record<string, string[]> }>("/areas", { token: null }).then((r) => r.areas));

export function AddressFields(props: { city: string; line: string; area: string; onLine: (v: string) => void; onArea: (v: string) => void }) {
  const [areas, setAreas] = useState<Record<string, string[]>>({});
  useEffect(() => {
    loadAreas()
      .then(setAreas)
      .catch(() => (areasOnce = undefined));
  }, []);
  const options = areas[props.city] ?? [];
  // A different city has different areas.
  useEffect(() => {
    if (props.area && options.length && !options.includes(props.area)) props.onArea("");
  }, [props.city, options.join("|")]);

  return (
    <div className="row">
      <label>
        Delivery address
        <input value={props.line} onChange={(e) => props.onLine(e.target.value)} required minLength={3} maxLength={200} autoComplete="street-address" placeholder="Flat 4B, 12th Main Road" />
      </label>
      <label>
        Area
        <select value={props.area} onChange={(e) => props.onArea(e.target.value)} required>
          <option value="" disabled>
            Choose an area
          </option>
          {options.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </label>
    </div>
  );
}

// The address for the API body.
export const addressBody = (line: string, area: string) => ({ line: line.trim(), area });
