import { describe, expect, it } from "vitest";
import { isConfirmation } from "../src/genie/matcher";

describe("isConfirmation (the only way a typed message places an order)", () => {
  it("accepts plain English and Hinglish yeses, in any case and with light punctuation", () => {
    for (const m of ["yes", "Yes!", "YES.", "y", "yeah", "yep", "yup", "sure", "confirm", "confirmed", "place it", "place the order", "go ahead", "yes please", "yes, place it", "ok go ahead", "do it", "order it", "haan", "haan ji", "ha", "han", "kar do", "order kar do", "haan kar do", "theek hai", "thik hai", "chalo", "👍", "  yes  "]) {
      expect(isConfirmation(m), m).toBe(true);
    }
  });

  it("rejects unclear, negative or mixed replies (they discard the preview instead)", () => {
    for (const m of ["", "  ", "hmm ok maybe", "maybe", "no", "nope", "not yet", "wait", "yes but make it two", "make it two", "yes and add a coke", "don't place it", "no don't", "nahi", "mat karo", "ok", "okay", "yesterday", "is it spicy?", "yes?", "place it later", "cancel"]) {
      expect(isConfirmation(m), m).toBe(false);
    }
  });

  it("ignores very long messages even if they start with yes", () => {
    expect(isConfirmation(`yes ${"please ".repeat(30)}`)).toBe(false);
  });
});
