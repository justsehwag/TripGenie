import { describe, expect, it } from "vitest";
import { buildItineraryPdf, type PdfImage } from "../lib/pdf";
import { parsePdf, toLatin1, validatePdf } from "./helpers/pdf-structure";
import type { TripDay, TripPricing } from "../lib/types";

function makeJpeg(w = 300, h = 200): Uint8Array {
  const sof = [8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0];
  const len = sof.length + 2;
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, len >> 8, len & 255, ...sof, 0xff, 0xda, 0, 2, 0x12, 0x34, 0xff, 0xd9]);
}
const img = (key: string, w = 300, h = 200): PdfImage => ({ bytes: makeJpeg(w, h), width: w, height: h, key });

const days = [{ day: 1, date: "2025-01-01", title: "Arrive", theme: "", activities: [], total: 0 }] as unknown as TripDay[];
const pricing = { flight: 1, stay: 2, activities: 3, gross: 6, discount: 0, finalPayable: 6 } as unknown as TripPricing;
const build = (images?: Parameters<typeof buildItineraryPdf>[5]) =>
  buildItineraryPdf("Paris", "Delhi to Paris", days, pricing, undefined, images);

describe("image embedding", () => {
  it("emits no XObjects when images are absent", () => {
    const text = toLatin1(build());
    expect(text).not.toContain("/XObject");
    expect(text).not.toContain("/DCTDecode");
  });

  it("embeds a valid hero with consistent xref, resources and Do", () => {
    const pdf = build({ hero: img("a") });
    expect(validatePdf(pdf)).toEqual([]);
    const p = parsePdf(pdf);
    const first = p.pages[0];
    expect(first.xobjectNames).toEqual(["Im1"]);
    expect(first.doNames).toEqual(["Im1"]);
    expect(p.pages.slice(1).every((pg) => pg.xobjectNames.length === 0)).toBe(true);
    expect(toLatin1(pdf)).toContain("/DCTDecode");
    expect(toLatin1(pdf)).toContain(" re W n ");
  });

  it("de-duplicates by key: one XObject, two Do", () => {
    const pdf = build({ hero: img("same"), stay: img("same") });
    expect(validatePdf(pdf)).toEqual([]);
    const p = parsePdf(pdf);
    expect([...p.objects.values()].filter((o) => o.dict.includes("/Subtype /Image"))).toHaveLength(1);
    expect(p.pages[0].doNames).toEqual(["Im1"]);
    expect(p.pages[p.pages.length - 1].doNames).toEqual(["Im1"]);
  });

  it("embeds distinct keys separately", () => {
    const pdf = build({ hero: img("a"), stay: img("b") });
    expect(validatePdf(pdf)).toEqual([]);
    expect([...parsePdf(pdf).objects.values()].filter((o) => o.dict.includes("/Subtype /Image"))).toHaveLength(2);
  });

  it("falls back to a placeholder for invalid images without throwing", () => {
    const good = makeJpeg();
    const bad: PdfImage[] = [
      { ...img("x"), bytes: new Uint8Array() },
      { ...img("x"), bytes: good.subarray(0, good.length - 2) },
      { ...img("x"), bytes: new Uint8Array([1, 2, 3, 4, 5]) },
      { ...img("x"), width: 0 },
      { ...img("x"), height: 10001 },
      { ...img("x"), width: 1.5 },
    ];
    for (const b of bad) {
      const pdf = build({ hero: b });
      expect(validatePdf(pdf)).toEqual([]);
      const text = toLatin1(pdf);
      expect(text).not.toContain("/XObject");
      expect(text).toContain("(Paris) Tj");
    }
  });

  it("keeps a valid image alongside an invalid one", () => {
    const pdf = build({ hero: { ...img("bad"), width: 0 }, stay: img("ok") });
    expect(validatePdf(pdf)).toEqual([]);
    expect(parsePdf(pdf).pages.at(-1)!.doNames).toEqual(["Im1"]);
  });
});
