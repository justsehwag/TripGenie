import { describe, expect, it } from "vitest";
import { sanitizeWebDetails } from "@/lib/itinerary/web-details";

const hours = {
  text: "Open daily 9:00-17:00",
  sourceUrl: "https://example.com/visit",
  sourceHost: "example.com",
  checkedAt: "2025-01-01T00:00:00.000Z",
};

describe("sanitizeWebDetails hours", () => {
  it("keeps a valid hours detail", () => {
    const out = sanitizeWebDetails({ checked: true, hours });
    expect(out).toEqual({ checked: true, hours });
  });

  it("drops hours with an http URL", () => {
    const out = sanitizeWebDetails({
      checked: true,
      hours: { ...hours, sourceUrl: "http://example.com/visit" },
    });
    expect(out).toEqual({ checked: true });
  });

  it("drops hours when the host does not match the URL", () => {
    const out = sanitizeWebDetails({
      checked: true,
      hours: { ...hours, sourceHost: "other.com" },
    });
    expect(out).toEqual({ checked: true });
  });

  it("drops hours with text over 240 characters but keeps 240", () => {
    expect(
      sanitizeWebDetails({ checked: true, hours: { ...hours, text: "a".repeat(241) } }),
    ).toEqual({ checked: true });
    const ok = sanitizeWebDetails({ checked: true, hours: { ...hours, text: "a".repeat(240) } });
    expect(ok?.hours?.text.length).toBe(240);
  });

  it("returns a payload without hours unchanged", () => {
    const tip = { ...hours, text: "Go early" };
    const input = { checked: true, tip, priceKind: "entry" as const };
    const out = sanitizeWebDetails(input);
    expect(out).toEqual(input);
    expect(out && "hours" in out).toBe(false);
  });
});
