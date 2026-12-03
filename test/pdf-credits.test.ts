import { describe, expect, it } from "vitest";
import { buildCredit, dedupeCredits, paginateCredits, sanitiseCredit } from "../lib/pdf-images/credits";

describe("sanitiseCredit", () => {
  it("transliterates accents", () => {
    expect(sanitiseCredit("Café")).toBe("Cafe");
    expect(sanitiseCredit("Zoë")).toBe("Zoe");
  });

  it("replaces CJK and emoji with ?", () => {
    expect(sanitiseCredit("東京")).toBe("??");
    expect(sanitiseCredit("a😀b")).toBe("a?b");
  });

  it("keeps exactly 120 chars untouched", () => {
    const s = "a".repeat(120);
    expect(sanitiseCredit(s)).toBe(s);
  });

  it("truncates 121+ chars to exactly 120 ending in ...", () => {
    for (const n of [121, 500]) {
      const out = sanitiseCredit("b".repeat(n));
      expect(out).toHaveLength(120);
      expect(out.endsWith("...")).toBe(true);
      expect(out.slice(0, 117)).toBe("b".repeat(117));
    }
  });

  it("output is always printable ASCII", () => {
    expect(/^[\x20-\x7E]*$/.test(sanitiseCredit("Ünï\tcødé 日本 😀\n" + "é".repeat(200)))).toBe(true);
  });
});

const cr = (text: string, source: "google" | "wikimedia" = "google") => ({ text, source });

describe("dedupeCredits", () => {
  it("keeps first occurrence order, each distinct text once", () => {
    const out = dedupeCredits([cr("B"), cr("A"), cr("B", "wikimedia"), cr("C"), cr("A")]);
    expect(out.map((c) => c.text)).toEqual(["B", "A", "C"]);
    expect(out[0].source).toBe("google");
  });

  it("dedupes by sanitised text", () => {
    expect(dedupeCredits([cr("Caf\u00e9"), cr("Cafe")])).toHaveLength(1);
  });

  it("handles empty input", () => {
    expect(dedupeCredits([])).toEqual([]);
  });
});

describe("paginateCredits", () => {
  const items = Array.from({ length: 7 }, (_, i) => cr(`c${i}`));

  it("splits without omitting or repeating", () => {
    const pages = paginateCredits(items, 3);
    expect(pages.map((p) => p.length)).toEqual([3, 3, 1]);
    expect(pages.flat()).toEqual(items);
  });

  it("returns no pages for no credits", () => {
    expect(paginateCredits([], 5)).toEqual([]);
  });

  it("handles capacity larger than the list", () => {
    expect(paginateCredits(items, 100)).toEqual([items]);
  });

  it("throws RangeError for capacity <= 0 or NaN", () => {
    for (const n of [0, -1, NaN, 0.5]) expect(() => paginateCredits(items, n)).toThrow(RangeError);
  });
});

describe("buildCredit", () => {
  it("google uses the author, else falls back to Google Maps", () => {
    expect(buildCredit("google", { author: "Ann Lee" })).toEqual({ text: "Photo: Ann Lee / Google Maps", source: "google" });
    for (const a of [undefined, null, "", "   \t"]) {
      expect(buildCredit("google", { author: a })).toEqual({ text: "Google Maps", source: "google" });
    }
    expect(buildCredit("google").text).toBe("Google Maps");
  });

  it("wikimedia builds from author and licence", () => {
    expect(buildCredit("wikimedia", { author: "Bob", licence: "CC BY-SA 4.0" })).toEqual({
      text: "Photo: Bob, CC BY-SA 4.0 / Wikimedia Commons",
      source: "wikimedia",
    });
    expect(buildCredit("wikimedia", { author: "Bob" }).text).toBe("Photo: Bob / Wikimedia Commons");
    expect(buildCredit("wikimedia", { licence: "CC0" }).text).toBe("Photo: CC0 / Wikimedia Commons");
    expect(buildCredit("wikimedia", { author: " ", licence: "CC0" }).text).toBe("Photo: CC0 / Wikimedia Commons");
  });

  it("wikimedia falls back to the fixed name only when both are absent", () => {
    expect(buildCredit("wikimedia").text).toBe("Wikimedia Commons");
    expect(buildCredit("wikimedia", { author: "", licence: "  " }).text).toBe("Wikimedia Commons");
  });

  it("sanitises output", () => {
    expect(buildCredit("google", { author: "Zoë 東" }).text).toBe("Photo: Zoe ? / Google Maps");
  });

  it("truncates the author first so the source name stays visible", () => {
    const g = buildCredit("google", { author: "x".repeat(300) }).text;
    expect(g).toHaveLength(120);
    expect(g.endsWith("... / Google Maps")).toBe(true);

    const w = buildCredit("wikimedia", { author: "y".repeat(300), licence: "CC BY 4.0" }).text;
    expect(w).toHaveLength(120);
    expect(w.endsWith("..., CC BY 4.0 / Wikimedia Commons")).toBe(true);
  });

  it("keeps the source name even with a very long licence", () => {
    const w = buildCredit("wikimedia", { author: "Bob", licence: "L".repeat(300) }).text;
    expect(w.length).toBeLessThanOrEqual(120);
    expect(w.endsWith(" / Wikimedia Commons")).toBe(true);
  });
});
