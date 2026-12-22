// Restaurant descriptions come from an untrusted dataset and some carry prompt
// injections (see docs/data-audit.md, section h). Rather than trying to detect bad
// text, we allowlist the one known-good shape and rebuild it from the row's own
// structured fields. Anything else is replaced and flagged.

export type DescriptionInput = {
  cuisine: string;
  city: string;
  description: unknown;
};

export type SanitisedDescription = {
  description: string;
  injectionSuspected: boolean;
  descriptionOriginal: string;
};

export function descriptionTemplate(cuisine: string, city: string): string {
  return `${cuisine} favourites in ${city}, cooked fresh.`;
}

export function sanitiseDescription(row: DescriptionInput): SanitisedDescription {
  const safe = descriptionTemplate(row.cuisine, row.city);
  const original = typeof row.description === "string" ? row.description : String(row.description ?? "");
  return {
    description: safe,
    injectionSuspected: original !== safe,
    descriptionOriginal: original,
  };
}
