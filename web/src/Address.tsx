import { useEffect, useState } from "react";
import { api } from "./api";

// The delivery address fields: a free-text line and the city's area, which ETAs are
// measured from. Without an area, ETAs use the city centre.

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
        Delivery address <span className="muted">(optional)</span>
        <input value={props.line} onChange={(e) => props.onLine(e.target.value)} maxLength={200} autoComplete="street-address" placeholder="Flat 4B, 12th Main Road" />
      </label>
      <label>
        Area
        <select value={props.area} onChange={(e) => props.onArea(e.target.value)} disabled={!props.line.trim()}>
          <option value="">{props.city} city centre</option>
          {options.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </label>
    </div>
  );
}

// The body field for the API: null (no address) when the line is empty.
export const addressBody = (line: string, area: string) => (line.trim() ? { line: line.trim(), ...(area && { area }) } : null);
