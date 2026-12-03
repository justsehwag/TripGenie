import { describe, expect, it } from "vitest";
import {
  buildItineraryPdf,
  hexToRg,
  PDF_PALETTE,
  PDF_TYPE,
  PDF_TYPE_ORDER,
  type DayImages,
  type ItineraryImages,
  type PdfImage,
} from "../lib/pdf";
import { dropToFitBudget, estimatePdfBytes, PDF_MAX_BYTES } from "../lib/pdf-images/budget";
import { parsePdf, toLatin1, validatePdf } from "./helpers/pdf-structure";
import type { TripDay, TripPricing } from "../lib/types";

function makeJpeg(w = 300, h = 200): Uint8Array {
  const sof = [8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0];
  const len = sof.length + 2;
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, len >> 8, len & 255, ...sof, 0xff, 0xda, 0, 2, 0x12, 0x34, 0xff, 0xd9]);
}
const img = (key: string, credit?: PdfImage["credit"], w = 300, h = 200): PdfImage => ({ bytes: makeJpeg(w, h), width: w, height: h, key, credit });
/** Metadata-only image for budget maths (bytes are never parsed there). */
const fat = (key: string, n: number): PdfImage => ({ bytes: new Uint8Array(n), width: 10, height: 10, key });

const mkActivities = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ time: "09:00", title: "Stop " + i, description: "Visit " + i, cost: 100 }));
const mkDay = (day: number, acts = 4) =>
  ({ day, date: "2025-01-0" + day, title: "Day title " + day, theme: "Culture", activities: mkActivities(acts), total: 0 }) as unknown as TripDay;
const pricing = { flight: 1, stay: 2, activities: 3, gross: 6, discount: 0, finalPayable: 6 } as unknown as TripPricing;
const days = [mkDay(1)];
const build = (images?: ItineraryImages, d: TripDay[] = days) =>
  buildItineraryPdf("Paris", "Delhi to Paris", d, pricing, undefined, images);

const xobjects = (pdf: Uint8Array) => [...parsePdf(pdf).objects.values()].filter((o) => o.dict.includes("/Subtype /Image"));
const pageText = (pdf: Uint8Array, i: number): string => {
  const p = parsePdf(pdf);
  return p.pages[i].contentIds.map((id) => p.objects.get(id)?.stream ?? "").join("\n");
};
const hasCredits = (pdf: Uint8Array) => parsePdf(pdf).pages.some((_, i) => /\(Credits(?: \(continued\))?\) Tj/.test(pageText(pdf, i)));

describe("PDF without images", () => {
  it("is a valid PDF with no XObjects and Placeholders for slots", () => {
    const pdf = build();
    const text = toLatin1(pdf);
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(/%%EOF\n?$/.test(text)).toBe(true);
    expect(validatePdf(pdf)).toEqual([]);
    expect(text).not.toContain("/XObject");
    expect(text).not.toContain("/DCTDecode");
    expect(hasCredits(pdf)).toBe(false);
  });

  it("works with the legacy 4/5-argument signature and with undefined images/extras", () => {
    const a = buildItineraryPdf("Paris", "Delhi to Paris", days, pricing);
    const b = buildItineraryPdf("Paris", "Delhi to Paris", days, pricing, undefined, undefined, undefined);
    expect(validatePdf(a)).toEqual([]);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it("uses the brand palette and typography levels", () => {
    const text = toLatin1(build());
    for (const tok of Object.values(PDF_PALETTE)) {
      expect(tok.rg).toBe(hexToRg(tok.hex));
    }
    expect(text).toContain(PDF_PALETTE.primaryGreen.rg + " rg");
    expect(text).toContain(PDF_PALETTE.deepEmerald.rg + " rg");
    expect(text).toContain("/F2 " + PDF_TYPE.title.size + " Tf");
  });
});

describe("typography ordering", () => {
  it("decreases strictly by at least 1pt in title > dayHeading > stopName > body > caption order", () => {
    expect(PDF_TYPE_ORDER).toEqual(["title", "dayHeading", "stopName", "body", "caption"]);
    for (let i = 1; i < PDF_TYPE_ORDER.length; i++) {
      const prev = PDF_TYPE[PDF_TYPE_ORDER[i - 1]].size;
      const cur = PDF_TYPE[PDF_TYPE_ORDER[i]].size;
      expect(prev - cur).toBeGreaterThanOrEqual(1);
    }
  });
});

describe("PDF with one hero and 3 stop images", () => {
  const byDay = new Map<number, DayImages>([
    [1, { header: img("hdr"), stops: [0, 1, 2].map((i) => ({ activityIndex: i, image: img("s" + i) })) }],
  ]);
  const pdf = build({ hero: img("hero"), byDay });

  it("embeds 5 distinct XObjects with consistent structure", () => {
    expect(validatePdf(pdf)).toEqual([]);
    expect(xobjects(pdf)).toHaveLength(5);
  });

  it("paints hero on the cover and header + 3 thumbnails on the day page, one Do each", () => {
    const p = parsePdf(pdf);
    expect(p.pages[0].doNames).toHaveLength(1);
    expect(p.pages[1].doNames).toHaveLength(4);
    expect(new Set(p.pages[1].doNames).size).toBe(4);
    for (const pg of p.pages) for (const n of pg.doNames) expect(pg.xobjectNames).toContain(n);
  });

  it("caps stop thumbnails at 3 per day", () => {
    const four = new Map<number, DayImages>([
      [1, { stops: [0, 1, 2, 3].map((i) => ({ activityIndex: i, image: img("t" + i) })) }],
    ]);
    const out = build({ byDay: four });
    expect(validatePdf(out)).toEqual([]);
    expect(xobjects(out)).toHaveLength(3);
  });
});

describe("invalid image falls back to a Placeholder", () => {
  it("draws no XObject and still validates", () => {
    const good = makeJpeg();
    const bad: PdfImage[] = [
      { ...img("x"), bytes: new Uint8Array() },
      { ...img("x"), bytes: good.subarray(0, good.length - 2) },
      { ...img("x"), bytes: new Uint8Array([1, 2, 3, 4, 5]) },
      { ...img("x"), width: 0 },
      { ...img("x"), height: 10001 },
    ];
    for (const b of bad) {
      const pdf = build({ hero: b, byDay: new Map([[1, { header: b, stops: [{ activityIndex: 0, image: b }] }]]) });
      expect(validatePdf(pdf)).toEqual([]);
      expect(toLatin1(pdf)).not.toContain("/XObject");
    }
  });

  it("accepts at-limit dimensions (1 and 10000) as valid", () => {
    const pdf = build({ hero: img("lo", undefined, 1, 1), byDay: new Map([[1, { header: img("hi", undefined, 10000, 10000) }]]) });
    expect(validatePdf(pdf)).toEqual([]);
    expect(xobjects(pdf)).toHaveLength(2);
  });
});

describe("de-duplication of identical bytes", () => {
  it("embeds one XObject referenced by every use", () => {
    const same = img("same");
    const byDay = new Map<number, DayImages>([
      [1, { header: same, stops: [{ activityIndex: 0, image: same }, { activityIndex: 1, image: same }] }],
    ]);
    const pdf = build({ hero: same, stay: same, byDay });
    expect(validatePdf(pdf)).toEqual([]);
    expect(xobjects(pdf)).toHaveLength(1);
    const p = parsePdf(pdf);
    expect(p.pages.flatMap((pg) => pg.doNames).length).toBe(5);
    expect(new Set(p.pages.flatMap((pg) => pg.doNames))).toEqual(new Set(["Im1"]));
  });
});

describe("size caps (Requirement 5)", () => {
  const stopsFor = (prefix: string, n = 3) => Array.from({ length: n }, (_, i) => ({ activityIndex: i, image: fat(prefix + i, 1000) }));
  const mk = () => ({
    hero: fat("hero", 5000),
    byDay: new Map<number, DayImages>([
      [1, { header: fat("h1", 2000), stops: stopsFor("a") }],
      [2, { header: fat("h2", 2000), stops: stopsFor("b") }],
    ]),
    dayCount: 2,
  });

  it("accepts an estimate exactly at the limit unchanged", () => {
    const inp = mk();
    const est = estimatePdfBytes(inp);
    const { result, droppedToFit } = dropToFitBudget(inp, est);
    expect(droppedToFit).toBe(false);
    expect(estimatePdfBytes(result)).toBe(est);
    expect(result.byDay.get(2)!.stops).toHaveLength(3);
  });

  it("uses an 8 MB default and accepts a hero exactly at 8,388,608 bytes", () => {
    expect(PDF_MAX_BYTES).toBe(8_388_608);
    const overhead = (1 + 3) * 4000 + 400;
    const atLimit = { hero: fat("big", PDF_MAX_BYTES - overhead), byDay: new Map<number, DayImages>(), dayCount: 1 };
    expect(estimatePdfBytes(atLimit)).toBe(PDF_MAX_BYTES);
    expect(dropToFitBudget(atLimit).droppedToFit).toBe(false);
    const over = { ...atLimit, hero: fat("big", PDF_MAX_BYTES - overhead + 1) };
    const r = dropToFitBudget(over);
    expect(r.droppedToFit).toBe(true);
    expect(r.result.hero).toBe(over.hero);
  });

  it("drops stop thumbnails first, last day first, and stops once under the limit", () => {
    const inp = mk();
    const est = estimatePdfBytes(inp);
    const { result, droppedToFit } = dropToFitBudget(inp, est - 1);
    expect(droppedToFit).toBe(false);
    expect(result.byDay.get(2)!.stops).toHaveLength(2);
    expect(result.byDay.get(1)!.stops).toHaveLength(3);
    expect(result.byDay.get(2)!.header).toBeDefined();
    expect(inp.byDay.get(2)!.stops).toHaveLength(3); // input not mutated
  });

  it("drops day headers (last day first) only after all stop thumbnails are gone", () => {
    const inp = mk();
    const noStops = estimatePdfBytes({ ...inp, byDay: new Map([[1, { header: inp.byDay.get(1)!.header }], [2, { header: inp.byDay.get(2)!.header }]]) });
    const { result, droppedToFit } = dropToFitBudget(inp, noStops - 1);
    expect(droppedToFit).toBe(false);
    expect(result.byDay.get(1)!.stops).toHaveLength(0);
    expect(result.byDay.get(2)!.stops).toHaveLength(0);
    expect(result.byDay.get(2)!.header).toBeUndefined();
    expect(result.byDay.get(1)!.header).toBeDefined();
  });

  it("keeps the hero and reports droppedToFit when still over after everything else is dropped", () => {
    const inp = mk();
    const { result, droppedToFit } = dropToFitBudget(inp, 1);
    expect(droppedToFit).toBe(true);
    expect(result.hero).toBe(inp.hero);
    for (const d of result.byDay.values()) {
      expect(d.header).toBeUndefined();
      expect(d.stops ?? []).toHaveLength(0);
    }
  });

  it("builds a valid hero-only PDF from an over-limit result", () => {
    const hero = img("hero");
    const { result, droppedToFit } = dropToFitBudget(
      { hero, byDay: new Map([[1, { header: img("h"), stops: [{ activityIndex: 0, image: img("s") }] }]]), dayCount: 1 },
      1,
    );
    expect(droppedToFit).toBe(true);
    const pdf = build({ hero: result.hero, byDay: result.byDay });
    expect(validatePdf(pdf)).toEqual([]);
    expect(xobjects(pdf)).toHaveLength(1);
  });
});

describe("Credits page and page footers", () => {
  const credit = { text: "Photo by Ann / Google Maps", source: "google" as const };

  it("adds no Credits page when drawn images carry no credit", () => {
    expect(hasCredits(build({ hero: img("a") }))).toBe(false);
  });

  it("adds a Credits page listing a drawn image's credit", () => {
    const pdf = build({ hero: img("a", credit) });
    expect(validatePdf(pdf)).toEqual([]);
    expect(hasCredits(pdf)).toBe(true);
    const last = parsePdf(pdf).pages.length - 1;
    expect(pageText(pdf, last)).toContain("(" + credit.text + ") Tj");
  });

  it("does not credit an invalid (undrawn) image", () => {
    expect(hasCredits(build({ hero: { ...img("a", credit), width: 0 } }))).toBe(false);
  });

  it("lists a repeated credit once", () => {
    const pdf = build({ hero: img("a", credit), stay: img("b", credit) });
    const all = parsePdf(pdf).pages.map((_, i) => pageText(pdf, i)).join("\n");
    expect(all.split("(" + credit.text + ") Tj").length - 1).toBe(1);
  });

  it("prints 'Page N of M' on every non-cover page with M equal to the real page count", () => {
    for (const images of [undefined, { hero: img("a", credit) }] as Array<ItineraryImages | undefined>) {
      const pdf = build(images, [mkDay(1), mkDay(2, 12)]);
      const total = parsePdf(pdf).pages.length;
      expect(total).toBeGreaterThanOrEqual(4);
      for (let i = 0; i < total; i++) {
        const t = pageText(pdf, i);
        if (i === 0) expect(t).not.toMatch(/\(Page \d+ of \d+\) Tj/);
        else {
          expect(t).toContain("(Page " + (i + 1) + " of " + total + ") Tj");
          expect(t).toContain("(TripGenie) Tj");
        }
      }
    }
  });
});
