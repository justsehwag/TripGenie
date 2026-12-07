import type { TripDay, TripPricing } from "./types";
import { dedupeCredits, paginateCredits } from "./pdf-images/credits";
import { encodeJpegXObject, parseJpeg, type JpegInfo } from "./pdf-jpeg";
import { fitImage, layoutCover, layoutDay, type DayLayout, type FitMode, type Rect } from "./pdf-layout";

/**
 * PDF Exporter — branded, designed, dependency-free (design section 16).
 *
 * Hand-rolls a PDF 1.4 document using only core drawing operators (filled
 * rectangles, strokes, colored text, two Helvetica faces). No external
 * runtime dependency (Req 14.2). Pure byte generator: same signature as before.
 *
 * Palette: emerald #16B982, deep #087F63, orange #FF901F. Requirements 14.1-14.3.
 */

// ---------------------------------------------------------------------------
// Design system (task 7.1, Requirements 2.2, 2.3, 2.7).
// ---------------------------------------------------------------------------

export const BRAND_NAME = "TripGenie";

/** Converts a #RRGGBB token to a PDF DeviceRGB operand string ("r g b", 0..1, 3 dp). Pure. */
export const hexToRg = (hex: string): string => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return "0 0 0";
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => String(Math.round((v / 255) * 1000) / 1000)).join(" ");
};

/** Brand tokens copied from app/globals.css (hex) with their PDF rg operands. */
export const PDF_PALETTE = {
  primaryGreen: { hex: "#16B982", rg: hexToRg("#16B982") }, // --color-primary-green
  deepEmerald: { hex: "#087F63", rg: hexToRg("#087F63") },  // --color-deep-emerald
  warmSand: { hex: "#FBF7F0", rg: hexToRg("#FBF7F0") },     // --color-warm-sand
  actionOrange: { hex: "#FF901F", rg: hexToRg("#FF901F") }, // --color-action-orange
  deepPine: { hex: "#1C2A25", rg: hexToRg("#1C2A25") },     // --color-deep-pine
  paleMint: { hex: "#E8FAF2", rg: hexToRg("#E8FAF2") },     // --color-pale-mint
} as const;

export type PdfFont = "F1" | "F2"; // F1 = Helvetica, F2 = Helvetica-Bold
export type TypeLevel = "title" | "dayHeading" | "stopName" | "body" | "caption";

/**
 * Typography hierarchy, in strictly decreasing size order with every step >= 1 pt.
 * title > dayHeading > stopName > body > caption (body/caption form the fourth level).
 */
export const PDF_TYPE: Readonly<Record<TypeLevel, { size: number; font: PdfFont }>> = {
  title: { size: 30, font: "F2" },
  dayHeading: { size: 18, font: "F2" },
  stopName: { size: 11, font: "F2" },
  body: { size: 9.5, font: "F1" },
  caption: { size: 7.5, font: "F1" },
};

/** Level names in the order their sizes must decrease. */
export const PDF_TYPE_ORDER: readonly TypeLevel[] = ["title", "dayHeading", "stopName", "body", "caption"];

const EMERALD = PDF_PALETTE.primaryGreen.rg;
const DEEP = PDF_PALETTE.deepEmerald.rg;
const SAND = PDF_PALETTE.warmSand.rg;
const ORANGE = PDF_PALETTE.actionOrange.rg;
const INK = "0.102 0.122 0.157";
const SLATE = "0.412 0.447 0.498";
const MIST = "0.953 0.969 0.965";
const CARD = "0.976 0.984 0.980";
const WHITE = "1 1 1";
const CREAM = "0.92 0.98 0.96";
const LINE = "0.894 0.918 0.906";

const PAGE_W = 612;
const PAGE_H = 792;
const M = 54;

/**
 * Fonts declare /Encoding /WinAnsiEncoding, so these Unicode characters are written as their
 * WinAnsi octal escapes instead of being stripped. Everything else non-ASCII is still dropped.
 */
const WINANSI_ESC: Readonly<Record<string, string>> = {
  "\u20AC": "\\200", "\u2018": "\\221", "\u2019": "\\222", "\u201C": "\\223",
  "\u201D": "\\224", "\u2022": "\\225", "\u2013": "\\226", "\u2014": "\\227",
};
const KEEP_NON_ASCII = "\\u20AC\\u2018\\u2019\\u201C\\u201D\\u2022\\u2013\\u2014";
const NON_RENDERABLE = new RegExp("[^\\x20-\\x7E" + KEEP_NON_ASCII + "]", "g");
const WINANSI_CHARS = new RegExp("[" + KEEP_NON_ASCII + "]", "g");

/** NFKD, then drop what Helvetica/WinAnsi cannot show (keeps the WINANSI_ESC characters). */
const sanitize = (v: unknown): string => (v == null ? "" : String(v)).normalize("NFKD").replace(NON_RENDERABLE, "");
const escParens = (s: string): string => s.replace(/([\\()])/g, "\\$1");

const esc = (v: string): string => escParens(sanitize(v)).replace(WINANSI_CHARS, (m) => WINANSI_ESC[m]);
const wrap = (value: string, width: number): string[] => {
  const words = escParens(sanitize(value)).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line && (line + " " + word).length > width) {
      lines.push(line);
      line = word;
    } else line = line ? line + " " + word : word;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
};

const inrMoney = (n: number): string => "INR " + Math.round(Number(n) || 0);

/** Optional display currency. `rate` is units of `currency` per 1 INR. */
export interface PdfDisplay { currency: string; rate: number; provider: string; date: string }

type MoneyFn = (n: number) => string;

const displayMoney = (d: PdfDisplay): MoneyFn => (n) => {
  const v = (Number(n) || 0) * d.rate;
  const code = String(d.currency || "").toUpperCase().replace(/[^A-Z]/g, "");
  return code + " " + Math.round(Number.isFinite(v) ? v : 0);
};

const validDisplay = (d?: PdfDisplay): d is PdfDisplay =>
  !!d && typeof d.currency === "string" && /^[A-Za-z]{3}$/.test(d.currency) && d.currency.toUpperCase() !== "INR" && Number.isFinite(d.rate) && d.rate > 0;

class Canvas {
  ops: string[] = [];
  fill(c: string) { this.ops.push(c + " rg"); return this; }
  box(x: number, y: number, w: number, h: number) { this.ops.push(x + " " + y + " " + w + " " + h + " re f"); return this; }
  frame(c: string, x: number, y: number, w: number, h: number, lw = 0.8) {
    this.ops.push(c + " RG " + lw + " w " + x + " " + y + " " + w + " " + h + " re S"); return this;
  }
  hline(c: string, x1: number, y: number, x2: number, lw = 0.6) {
    this.ops.push(c + " RG " + lw + " w " + x1 + " " + y + " m " + x2 + " " + y + " l S"); return this;
  }
  text(x: number, y: number, size: number, font: string, color: string, value: string) {
    this.ops.push("BT " + color + " rg /" + font + " " + size + " Tf 1 0 0 1 " + x + " " + y + " Tm (" + esc(value) + ") Tj ET");
    return this;
  }
  /** Text at one of the PDF_TYPE hierarchy levels (size and face come from the table). */
  typeText(x: number, y: number, level: TypeLevel, color: string, value: string) {
    const t = PDF_TYPE[level];
    return this.text(x, y, t.size, t.font, color, value);
  }
  build() { return this.ops.join("\n"); }
}

/**
 * Byte-chunk PDF writer. Offsets are running byte counts, so binary streams
 * (JPEG) can be appended with `bytes()` without corruption.
 * Text chunks use TextEncoder (UTF-8): identical to the previous output, and
 * for the ASCII-only text produced via esc() it is also identical to latin1.
 */
class PdfWriter {
  private chunks: Uint8Array[] = [];
  private enc = new TextEncoder();
  offset = 0;
  text(s: string): void { this.bytes(this.enc.encode(s)); }
  bytes(b: Uint8Array): void { this.chunks.push(b); this.offset += b.length; }
  finish(): Uint8Array {
    const out = new Uint8Array(this.offset);
    let p = 0;
    for (const c of this.chunks) { out.set(c, p); p += c.length; }
    return out;
  }
}

const DISCLAIMER = "Estimated plan - amounts indicative; no payment taken, no ticket or room issued.";


/** Header band and the footer background/disclaimer for non-cover pages. Page numbers come from pageFooter. */
function chrome(c: Canvas): void {
  c.fill(EMERALD).box(0, PAGE_H - 24, PAGE_W, 24);
  c.fill(ORANGE).box(0, PAGE_H - 28, PAGE_W, 4);
  c.text(M, PAGE_H - 17, 10, "F2", WHITE, BRAND_NAME);
  c.text(PAGE_W - M - 96, PAGE_H - 17, 8, "F1", WHITE, "AI travel planner");
  c.fill(SAND).box(0, 0, PAGE_W, 28);
  c.hline(LINE, M, 28, PAGE_W - M);
  c.typeText(M, 10, "caption", SLATE, DISCLAIMER);
}

/** Footer text for page `n` of `total` (1-based, total includes the Cover_Page). Second pass only. */
export function pageFooter(n: number, total: number): string {
  const c = new Canvas();
  c.text(PAGE_W - M - 118, 10, PDF_TYPE.caption.size, "F2", DEEP, BRAND_NAME);
  c.typeText(PAGE_W - M - 68, 10, "caption", SLATE, "Page " + n + " of " + total);
  return c.build();
}

/**
 * Second pass: once every page stream exists, the true total is known, so each
 * non-cover page (index >= 1) gets "TripGenie" and "Page N of M". Pages added later
 * (e.g. Credits overflow) are counted automatically because this runs last.
 */
function withFooters(streams: string[]): string[] {
  const total = streams.length;
  return streams.map((s, i) => (i === 0 ? s : s + "\n" + pageFooter(i + 1, total)));
}

/** Filled circle via four Bezier arcs. */
function circle(c: Canvas, cx: number, cy: number, r: number): void {
  const k = 0.5523 * r;
  c.ops.push(
    fmt(cx + r) + " " + fmt(cy) + " m " +
    fmt(cx + r) + " " + fmt(cy + k) + " " + fmt(cx + k) + " " + fmt(cy + r) + " " + fmt(cx) + " " + fmt(cy + r) + " c " +
    fmt(cx - k) + " " + fmt(cy + r) + " " + fmt(cx - r) + " " + fmt(cy + k) + " " + fmt(cx - r) + " " + fmt(cy) + " c " +
    fmt(cx - r) + " " + fmt(cy - k) + " " + fmt(cx - k) + " " + fmt(cy - r) + " " + fmt(cx) + " " + fmt(cy - r) + " c " +
    fmt(cx + k) + " " + fmt(cy - r) + " " + fmt(cx + r) + " " + fmt(cy - k) + " " + fmt(cx + r) + " " + fmt(cy) + " c f",
  );
}

/** Vector logo: emerald map pin with an orange sun. Centre of the pin head is (cx, cy). */
function drawLogo(c: Canvas, cx: number, cy: number, r: number): void {
  c.fill(EMERALD);
  circle(c, cx, cy, r);
  c.ops.push(fmt(cx - 0.85 * r) + " " + fmt(cy - 0.55 * r) + " m " + fmt(cx + 0.85 * r) + " " + fmt(cy - 0.55 * r) + " l " + fmt(cx) + " " + fmt(cy - 2.3 * r) + " l f");
  c.fill(ORANGE);
  circle(c, cx, cy, r * 0.5);
}

/** Cover_Page: hero (photo or Placeholder), title, route, dates, logo and totals. No footer. */
function coverContent(
  title: string, route: string, days: TripDay[], pricing: TripPricing, money: MoneyFn = inrMoney,
  hero?: { reg: ImageRegistry; used: Set<string>; img?: PdfImage },
): string {
  const c = new Canvas();
  const L = layoutCover(days, title);

  // Hero spans the content width over the layout's vertical extent.
  const slot: Rect = { x: M, y: L.hero.y, w: PAGE_W - 2 * M, h: L.hero.h };
  if (hero) drawImageOrPlaceholder(c, hero.reg, hero.used, hero.img, slot, "cover", "");
  else drawPlaceholder(c, slot, "");

  // Top brand bar with the logo.
  c.fill(DEEP).box(0, PAGE_H - 28, PAGE_W, 28);
  c.fill(ORANGE).box(0, PAGE_H - 30, PAGE_W, 2);
  drawLogo(c, M + 6, PAGE_H - 12, 6);
  c.text(M + 20, PAGE_H - 18, 12, "F2", WHITE, BRAND_NAME);
  c.text(PAGE_W - M - 120, PAGE_H - 17, 9, "F1", CREAM, "Your AI-designed journey");

  // Text panel over the lower part of the hero.
  const titleLines = L.titleLines.length ? L.titleLines : [""];
  let ty = L.titleBaseline;
  const panelTop = L.titleBaseline + 34;
  const afterTitle = L.titleBaseline - titleLines.length * L.titleLineHeight;
  const panelBottom = afterTitle - 54;
  c.fill(DEEP).box(M, panelBottom, PAGE_W - 2 * M, panelTop - panelBottom);
  c.fill(ORANGE).box(M, panelTop - 4, PAGE_W - 2 * M, 4);
  for (const l of titleLines) { c.text(M + 18, ty, 30, "F2", WHITE, l); ty -= L.titleLineHeight; }
  c.fill(ORANGE).box(M + 18, ty + 8, 68, 5);
  c.text(M + 18, ty - 16, 13, "F1", CREAM, route);

  const span = days.reduce((m, d) => (Number.isInteger(d.day) && d.day > m ? d.day : m), days.length); const nights = Math.max(0, span - 1);
  const first = days[0]?.date, last = days[days.length - 1]?.date;
  const dates = first ? (last && last !== first ? first + " to " + last : first) + "   -   " : "";
  c.text(M + 18, ty - 36, 11, "F1", CREAM, dates + span + " day plan   -   " + nights + " night" + (nights === 1 ? "" : "s"));

  const { x: cx, y: cy, w: cw, h: ch } = L.totalsCard;
  c.fill(WHITE).box(cx, cy, cw, ch);
  c.frame(LINE, cx, cy, cw, ch);
  c.fill(EMERALD).box(cx, cy + ch - 6, cw, 6);

  c.text(cx + 22, cy + ch - 34, 10, "F1", SLATE, "ESTIMATED TRIP TOTAL");
  c.text(cx + 22, cy + ch - 76, 30, "F2", DEEP, money(pricing.finalPayable));
  c.hline(LINE, cx + 22, cy + ch - 92, cx + cw - 22);

  c.text(cx + 22, cy + ch - 112, 9.5, "F1", INK, "Flights  " + money(pricing.flight) + "      Stay  " + money(pricing.stay) + "      Activities  " + money(pricing.activities));
  c.text(cx + 22, cy + ch - 130, 9.5, "F1", SLATE, "Gross  " + money(pricing.gross));
  const disc = pricing.coupon ? pricing.coupon + " discount   -" + money(pricing.discount) : "No discount applied";
  c.text(cx + 22, cy + ch - 148, 9.5, "F1", pricing.coupon ? DEEP : SLATE, disc);

  c.typeText(M, cy - 24, "caption", SLATE, DISCLAIMER);
  return c.build();
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;

/** Valid stop thumbnails keyed by activity index (in range, unique, at most 3 per day). */
function dayThumbs(day: TripDay, di?: DayImages): Map<number, PdfImage> {
  const out = new Map<number, PdfImage>();
  for (const s of di?.stops ?? []) {
    if (out.size >= 3) break;
    if (!s || !Number.isInteger(s.activityIndex) || s.activityIndex < 0 || s.activityIndex >= day.activities.length) continue;
    if (out.has(s.activityIndex) || !validateImage(s.image)) continue;
    out.set(s.activityIndex, s.image);
  }
  return out;
}

/** One Day_Page per layout page (continuation pages when the stops overflow). Pure apart from registering images. */
function dayPages(
  day: TripDay, di: DayImages | undefined, L: DayLayout, thumbs: Map<number, PdfImage>,
  reg: ImageRegistry, money: MoneyFn,
): Array<{ stream: string; used: Set<string> }> {
  const rowFill = ["0.98 0.99 0.985", CARD];
  const pages: Array<{ stream: string; used: Set<string> }> = [];
  for (let p = 0; p < L.pageCount; p++) {
    const c = new Canvas();
    const used = new Set<string>();
    let freeY = 0;
    if (p === 0) {
      const h = L.header;
      c.fill(EMERALD).box(h.x, h.y, h.w, h.h);
      drawImageOrPlaceholder(c, reg, used, di?.header, { x: h.w - 120, y: h.y, w: 120, h: h.h }, "cover", "");
      c.fill(DEEP).box(M - 20, h.y + 14, 50, 50);
      c.text(M - 20 + 12, h.y + 32, 20, "F2", WHITE, String(day.day));
      c.text(M + 46, h.y + 48, 9, "F1", CREAM, "DAY " + day.day);
      c.text(M + 46, h.y + 28, 15, "F2", WHITE, (day.title || "").slice(0, 34));
      const when = ISO_DATE.test(String(day.date || "")) ? String(day.date) : "Day " + day.day;
      c.text(M + 46, h.y + 12, 9, "F1", CREAM, when + (day.theme ? "   -   " + String(day.theme).slice(0, 40) : ""));
      freeY = h.y - 24;
    } else {
      const h = L.continuationHeader;
      c.fill(EMERALD).box(h.x, h.y, h.w, h.h);
      c.fill(DEEP).box(M - 20, h.y + 6, 50, 28);
      c.text(M - 20 + 12, h.y + 14, 14, "F2", WHITE, String(day.day));
      c.text(M + 46, h.y + 14, 13, "F2", WHITE, "Day " + day.day + " (continued)");
      freeY = h.y - 24;
    }

    const span = L.timelineSpans.find((s) => s.page === p);
    if (span) c.ops.push(LINE + " RG 2 w " + fmt(L.timelineX) + " " + fmt(span.y0) + " m " + fmt(L.timelineX) + " " + fmt(span.y1) + " l S");

    for (const r of L.rows) {
      if (r.page !== p) continue;
      const a = day.activities[r.activityIndex];
      c.fill(rowFill[r.activityIndex % 2]).box(r.box.x, r.box.y, r.box.w, r.box.h);
      c.fill(ORANGE).box(r.box.x, r.box.y, 3, r.box.h);
      const top = r.box.y + r.box.h;
      c.text(M + 12, top - 12, 9, "F2", DEEP, a.time || "");
      const desc = wrap((a.title || "") + " - " + (a.description || ""), r.wrapChars).slice(0, r.lines);
      desc.forEach((d, k) => c.text(r.textBlock.x, top - 12 - k * 12, 9.5, k === 0 ? "F2" : "F1", INK, d));
      c.text(r.costBox.x, top - 12, 9, "F2", DEEP, money(a.cost));
      const img = r.thumb ? thumbs.get(r.activityIndex) : undefined;
      if (r.thumb && img) {
        drawImageOrPlaceholder(c, reg, used, img, r.thumb, "contain", "");
        c.frame(LINE, r.thumb.x, r.thumb.y, r.thumb.w, r.thumb.h, 0.5);
      }
      c.fill(DEEP);
      circle(c, r.marker.x, r.marker.y, 4);
      c.fill(WHITE);
      circle(c, r.marker.x, r.marker.y, 1.6);
    }

    if (p === 0 && day.activities.length === 0) c.text(M + 12, freeY, 10, "F1", SLATE, "Free day - no planned activities.");

    if (p === L.pageCount - 1) {
      c.fill(MIST).box(M, 40, PAGE_W - 2 * M, 22);
      c.fill(ORANGE).box(M, 40, 3, 22);
      c.text(M + 12, 47, 10, "F2", DEEP, "Day " + day.day + " estimate");
      c.text(PAGE_W - M - 90, 47, 11, "F2", DEEP, money(day.total));
    }
    chrome(c);
    pages.push({ stream: c.build(), used });
  }
  return pages;
}
function summaryContent(title: string, route: string, pricing: TripPricing, money: MoneyFn = inrMoney, display?: PdfDisplay, budget?: { status: "over" | "within" | "under"; text: string }): string {
  const c = new Canvas();
  const headY = PAGE_H - 44 - 60;
  c.fill(EMERALD).box(0, headY, PAGE_W, 60);
  c.text(M, headY + 32, 18, "F2", WHITE, "Trip summary");
  c.text(M, headY + 14, 9.5, "F1", CREAM, route);

  // Vertical plan (PDF y, origin bottom-left):
  //   688-748  title band
  //   490-652  cost card (column header 628-652, 5 lines of 28 = 488-628)
  //   424-476  total row (52)
  //   364-416  exchange-rate note (display currency only)
  //   RESERVED for task 7.5: 190-345 Stay_Section, 40-180 Flight_Section (both clear of the card, note and footer at 0-28)
  const CARD_X = M;
  const CARD_W = PAGE_W - 2 * M;
  const AMT_R = PAGE_W - M - 14; // right edge of amounts
  const amount = (y: number, size: number, font: PdfFont, color: string, v: string) =>
    c.text(AMT_R - v.length * size * (font === "F2" ? 0.58 : 0.54), y, size, font, color, v);

  // Column header strip
  c.fill(DEEP).box(CARD_X, 628, CARD_W, 24);
  c.text(CARD_X + 14, 636, PDF_TYPE.stopName.size, PDF_TYPE.stopName.font, WHITE, "Cost summary");
  amount(636, PDF_TYPE.stopName.size, PDF_TYPE.stopName.font, WHITE, "Amount");

  const hasCoupon = !!pricing.coupon;
  const rows: Array<{ label: string; val: string; bold: boolean; color: string; fill: string }> = [
    { label: "Flights", val: money(pricing.flight), bold: false, color: INK, fill: CARD },
    { label: "Stay", val: money(pricing.stay), bold: false, color: INK, fill: WHITE },
    { label: "Activities", val: money(pricing.activities), bold: false, color: INK, fill: CARD },
    { label: "Gross total", val: money(pricing.gross), bold: true, color: INK, fill: PDF_PALETTE.paleMint.rg },
    {
      label: hasCoupon ? pricing.coupon + " discount" : "No discount applied",
      val: hasCoupon ? "-" + money(pricing.discount) : money(0),
      bold: false, color: hasCoupon ? DEEP : SLATE, fill: MIST,
    },
  ];
  let top = 628;
  for (const r of rows) {
    const font: PdfFont = r.bold ? "F2" : PDF_TYPE.body.font;
    c.fill(r.fill).box(CARD_X, top - 28, CARD_W, 28);
    c.text(CARD_X + 14, top - 18, 11, font, r.color, r.label);
    amount(top - 18, 11, font, r.color, r.val);
    c.hline(LINE, CARD_X, top - 28, CARD_X + CARD_W);
    top -= 28;
  }
  c.frame(LINE, CARD_X, top, CARD_W, 628 + 24 - top, 0.8);

  // Total row: distinct fill and bold face
  const ty = 424;
  c.fill(DEEP).box(CARD_X, ty, CARD_W, 52);
  c.fill(ORANGE).box(CARD_X, ty, 5, 52);
  c.text(CARD_X + 20, ty + 20, 12, "F2", CREAM, "FINAL ITINERARY TOTAL");
  amount(ty + 18, 22, "F2", WHITE, money(pricing.finalPayable));

  if (display) {
    const code = display.currency.toUpperCase();
    c.fill(SAND).box(CARD_X, 364, CARD_W, 52);
    c.text(M + 14, 396, 10, "F2", INK, "Final total in INR: " + inrMoney(pricing.finalPayable));
    c.text(M + 14, 380, 9, "F1", SLATE,
      "Rate: 1 INR = " + Number(display.rate.toPrecision(6)) + " " + code + "  -  " + (display.provider || "unknown provider") + "  -  " + (display.date || "date unavailable"));
    if (/ExchangeRate-API/i.test(display.provider || "")) c.text(M + 14, 369, 9, "F1", SLATE, "Rates By Exchange Rate API");
  }

  if (budget && budget.text) {
    // Below the total row and exchange-rate note, above the Stay section (190-345).
    c.text(M + 14, 350, 10, "F2", INK, budget.text);
  }

  chrome(c);
  return c.build();
}

export interface Credit {
  /** Attribution text, already WinAnsi-sanitised and truncated (<=120 chars). */
  text: string;
  /** Distinguishes Credits-section grouping; not drawn. */
  source: "google" | "wikimedia";
}

export interface PdfImage {
  /** Baseline or progressive JPEG bytes, starting FF D8 FF, ending FF D9. */
  bytes: Uint8Array;
  width: number;
  height: number;
  /** Stable de-duplication key (e.g. the photo resource name or source URL). */
  key: string;
  credit?: Credit;
}

/** One image slot per day; any field may be absent (Placeholder is drawn instead). */
export interface DayImages {
  header?: PdfImage;
  /** Stop thumbnails in itinerary order, each tagged with its originating activity index. */
  stops?: Array<{ activityIndex: number; image: PdfImage }>;
}

export interface ItineraryImages {
  hero?: PdfImage;
  byDay?: Map<number, DayImages>; // keyed by TripDay.day
  /** Hotel thumbnail for the Stay_Section. Absent when the app shows no hotel image. */
  stay?: PdfImage;
}

export type PriceSourceLabel = string; // e.g. "Live flight search", "AI estimate", "Estimated price"

export interface PdfStayExtra {
  kind: "priced";
  hotelName: string;
  ratePerNightInr: number;
  nights: number;
  rooms: number;
  totalInr: number;
  sourceLabel: PriceSourceLabel;
  isEstimate: boolean;
  /** True when this amount is NOT part of the grand total. */
  excludedFromTotal: boolean;
  bookingUrl?: string;
  bookingProvider?: string;
  /** Tax wording shown next to the price (printing: see the Stay_Section). */
  taxLabel?: string;
}

export interface PdfFlightExtra {
  kind: "priced";
  route: string;
  airline?: string;
  flightNo?: string;
  travelDate?: string;
  perPersonInr: number;
  partyInr: number;
  sourceLabel: PriceSourceLabel;
  isEstimate: boolean;
  excludedFromTotal: boolean;
  bookingUrl?: string;
  bookingProvider?: string;
  /** Tax wording shown next to the price. */
  taxLabel?: string;
}

export type PdfStaySlot = PdfStayExtra | { kind: "no-hotel"; message: string };
export type PdfFlightSlot =
  | PdfFlightExtra
  | { kind: "no-airport"; message: string }
  | { kind: "no-flights-for-dates"; message: string };

export interface PdfTravelExtras {
  stay: PdfStaySlot;
  flight: PdfFlightSlot;
  stayInTotalInr: number;
  flightInTotalInr: number;
  /** On-ground budget line for the cost summary (ASCII text, " - " separators). Absent when the trip has no on-ground amount. */
  budget?: { status: "over" | "within" | "under"; text: string };
}

// ---------------------------------------------------------------------------
// Image embedding (task 6.4): validation, XObject id reservation, de-duplication.
// ---------------------------------------------------------------------------

const fmt = (n: number): string => String(Math.round(n * 1000) / 1000);

/** Five-check acceptance rule: signature, EOI, non-empty, integer dims 1..10000, parseJpeg success. */
function validateImage(img: PdfImage | undefined): JpegInfo | null {
  try {
    if (!img || !(img.bytes instanceof Uint8Array) || img.bytes.length === 0) return null;
    const b = img.bytes;
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
    if (b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return null;
    const dimOk = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 10000;
    if (!dimOk(img.width) || !dimOk(img.height)) return null;
    return parseJpeg(b);
  } catch {
    return null;
  }
}

interface ImageObject { dict: string; streamBytes: Uint8Array }

/** Allocates XObject ids (after the page/content objects) and de-duplicates by PdfImage.key. */
class ImageRegistry {
  private byKey = new Map<string, { name: string; id: number }>();
  readonly objects = new Map<number, ImageObject>();
  /** Credits of images actually painted (a valid image that got a Do), in draw order. */
  readonly drawnCredits: Credit[] = [];
  constructor(private nextId: number) {}
  /** Returns the XObject name for a valid image, or null (invalid => caller draws a Placeholder). */
  register(img: PdfImage | undefined): { name: string; id: number } | null {
    const info = validateImage(img);
    if (!info || !img) return null;
    const hit = this.byKey.get(img.key);
    if (hit) return hit;
    const ref = { name: "Im" + (this.byKey.size + 1), id: this.nextId++ };
    this.byKey.set(img.key, ref);
    this.objects.set(ref.id, encodeJpegXObject(img.bytes, info));
    return ref;
  }
  get maxId(): number { return this.nextId - 1; }
  get xobjectIds(): Map<string, number> { return new Map([...this.byKey.values()].map((v) => [v.name, v.id])); }
}

/** Brand block with the place name, same dimensions as the slot it replaces. */
function drawPlaceholder(c: Canvas, slot: Rect, name: string): void {
  c.fill(DEEP).box(slot.x, slot.y, slot.w, slot.h);
  c.fill(ORANGE).box(slot.x, slot.y, 5, slot.h);
  c.text(slot.x + 18, slot.y + slot.h / 2 - 4, 13, "F2", WHITE, (name || "").slice(0, 40));
}

/**
 * Draws `img` into `slot` (clipped, positioned via fitImage), or a Placeholder when the
 * image is absent/invalid. `used` collects the XObject names this page paints.
 */
function drawImageOrPlaceholder(
  c: Canvas, reg: ImageRegistry, used: Set<string>, img: PdfImage | undefined, slot: Rect, mode: FitMode, name: string,
): void {
  const ref = reg.register(img);
  if (!ref || !img) { drawPlaceholder(c, slot, name); return; }
  const r = fitImage(img.width, img.height, slot, mode);
  used.add(ref.name);
  if (img.credit) reg.drawnCredits.push(img.credit);
  c.ops.push(
    "q " + fmt(slot.x) + " " + fmt(slot.y) + " " + fmt(slot.w) + " " + fmt(slot.h) + " re W n " +
    fmt(r.w) + " 0 0 " + fmt(r.h) + " " + fmt(r.x) + " " + fmt(r.y) + " cm /" + ref.name + " Do Q",
  );
}

// ---------------------------------------------------------------------------
// Stay_Section and Flight_Section (task 7.5, Requirement 10).
// ---------------------------------------------------------------------------

/** Mirrors NO_HOTEL_MESSAGE in lib/pdf-travel-extras.ts (not imported: pdf.ts must stay free of non-relative imports). */
const FALLBACK_NO_HOTEL = "No live hotel rate available";
/** Mirrors NO_FLIGHTS_FOR_DATES in lib/flight-availability.ts (same reason). */
const FALLBACK_NO_FLIGHTS = "No flights found for these dates";
const ESTIMATE_WORD = "Estimate";
const ESTIMATE_EXCLUDED = "Estimate, not included in total";

/** WinAnsi-safe plain text without PDF escaping (Canvas.text escapes once). */
const plain = (v: unknown): string =>
  sanitize(v).replace(/\s+/g, " ").trim();

const clip = (v: string, max: number): string => (v.length > max ? v.slice(0, Math.max(0, max - 3)) + "..." : v);

const amountSuffix = (isEstimate: boolean, excluded: boolean): string =>
  excluded ? "  (" + ESTIMATE_EXCLUDED + ")" : isEstimate ? "  (" + ESTIMATE_WORD + ")" : "";

/** Tax label for a priced slot, printed on its own line directly under the main amount (text only; no amount is touched). Empty when absent. */
const taxLine = (label: string | undefined): string[] => {
  const l = clip(plain(label), 60);
  return l ? [l] : [];
};

/** Provider and exact https URL as plain text;  provider only when there is no usable URL. */
function providerLines(provider: string | undefined, url: string | undefined, maxChars: number): string[] {
  const p = plain(provider);
  const u = plain(url);
  const httpsOk = /^https:\/\/\S+$/.test(u);
  const out: string[] = [];
  if (p) out.push(clip("Provider: " + p, maxChars));
  if (httpsOk) out.push(clip((p ? "" : "Provider: not stated  ") + "URL: " + u, maxChars));
  return out;
}

function sectionCard(c: Canvas, y: number, h: number, heading: string): void {
  const w = PAGE_W - 2 * M;
  c.fill(CARD).box(M, y, w, h);
  c.fill(DEEP).box(M, y + h - 24, w, 24);
  c.fill(ORANGE).box(M, y, 5, h);
  c.text(M + 14, y + h - 16, PDF_TYPE.stopName.size, PDF_TYPE.stopName.font, WHITE, heading);
  c.frame(LINE, M, y, w, h, 0.8);
}

function drawStaySection(c: Canvas, reg: ImageRegistry, used: Set<string>, slot: PdfStaySlot, img: PdfImage | undefined, money: MoneyFn): void {
  const Y = 190, H = 155;
  sectionCard(c, Y, H, "Stay");
  const priced = slot.kind === "priced";
  let maxChars = 90;
  if (priced || img) {
    const thumb: Rect = { x: PAGE_W - M - 134, y: Y + 8, w: 124, h: H - 24 - 16 };
    drawImageOrPlaceholder(c, reg, used, img, thumb, "contain", priced ? plain(slot.hotelName) || "Your stay" : "Your stay");
    maxChars = 58;
  }
  const X = M + 14;
  let y = Y + H - 40;
  const line = (font: PdfFont, color: string, v: string) => { c.text(X, y, 9.5, font, color, v); y -= 13; };
  if (slot.kind !== "priced") {
    line("F1", INK, clip(plain(slot.message), maxChars));
    return;
  }
  const suffix = amountSuffix(slot.isEstimate, slot.excludedFromTotal);
  line("F2", INK, clip(plain(slot.hotelName), 48));
  line("F1", INK, "Rate per night  " + money(slot.ratePerNightInr) + suffix);
  line("F1", INK, "Nights  " + slot.nights + "      Rooms  " + slot.rooms);
  line("F2", INK, "Total stay  " + money(slot.totalInr) + suffix);
  for (const l of taxLine(slot.taxLabel)) line("F1", SLATE, l);
  line("F1", SLATE, clip("Source: " + plain(slot.sourceLabel), maxChars));
  for (const l of providerLines(slot.bookingProvider, slot.bookingUrl, maxChars)) line("F1", SLATE, l);
}

function drawFlightSection(c: Canvas, slot: PdfFlightSlot, money: MoneyFn): void {
  const Y = 40, H = 140;
  sectionCard(c, Y, H, "Flight");
  const X = M + 14;
  const maxChars = 80;
  let y = Y + H - 40;
  let step = 13;
  const line = (font: PdfFont, color: string, v: string) => { c.text(X, y, 9.5, font, color, v); y -= step; };
  if (slot.kind !== "priced") {
    line("F1", INK, clip(plain(slot.message), maxChars));
    return;
  }
  // A tax label adds one line; tighten the step so the last line stays inside the card.
  if (plain(slot.taxLabel)) step = 12;
  const suffix = amountSuffix(slot.isEstimate, slot.excludedFromTotal);
  line("F2", INK, clip(plain(slot.route), maxChars));
  const airline = plain(slot.airline);
  const no = plain(slot.flightNo);
  if (airline && no) line("F1", INK, clip("Flight  " + airline + " " + no, maxChars));
  const date = plain(slot.travelDate);
  if (date) line("F1", INK, clip("Date  " + date, maxChars));
  line("F1", INK, "Per person  " + money(slot.perPersonInr) + suffix);
  line("F2", INK, "Party fare  " + money(slot.partyInr) + suffix);
  for (const l of taxLine(slot.taxLabel)) line("F1", SLATE, l);
  line("F1", SLATE, clip("Source: " + plain(slot.sourceLabel), maxChars));
  for (const l of providerLines(slot.bookingProvider, slot.bookingUrl, maxChars)) line("F1", SLATE, l);
}

/** Credits pages: heading at the top, one caption-size line per Credit from y 700 down to y 50 (above the footer). */
const CREDITS_TOP = 700, CREDITS_BOTTOM = 50, CREDITS_LINE = 13;
const CREDITS_PER_PAGE = Math.floor((CREDITS_TOP - CREDITS_BOTTOM) / CREDITS_LINE) + 1;

function creditsPages(credits: readonly Credit[]): string[] {
  return paginateCredits(dedupeCredits(credits), CREDITS_PER_PAGE).map((entries, p) => {
    const c = new Canvas();
    const headY = PAGE_H - 44 - 60;
    c.fill(EMERALD).box(0, headY, PAGE_W, 60);
    c.fill(ORANGE).box(0, headY, 6, 60);
    c.text(M, headY + 22, 18, "F2", WHITE, p === 0 ? "Credits" : "Credits (continued)");
    entries.forEach((e, i) => c.typeText(M, CREDITS_TOP - i * CREDITS_LINE, "caption", INK, e.text));
    return c.build();
  });
}
// `images.hero` is drawn on the Cover_Page; `images.stay` is drawn beside the Stay_Section card on the summary page.
export function buildItineraryPdf(title: string, route: string, days: TripDay[], pricing: TripPricing, display?: PdfDisplay, images?: ItineraryImages, extras?: PdfTravelExtras): Uint8Array {
  const active = validDisplay(display) ? display : undefined;
  const money = active ? displayMoney(active) : inrMoney;
  const dayInfo = days.map((d) => {
    const di = images?.byDay?.get(d.day);
    const thumbs = dayThumbs(d, di);
    const L = layoutDay(d, !!di?.header, thumbs.size, [...thumbs.keys()]);
    return { d, di, thumbs, L };
  });
  // Registry ids are 0-based image indexes; they are offset past all page/content ids (incl. Credits pages) below.
  const reg = new ImageRegistry(0);
  const summaryUsed = new Set<string>();
  const summary = summaryContent(title, route, pricing, money, active, extras?.budget);
  let summaryStream = summary;
  const coverUsed = new Set<string>();
  {
    const c = new Canvas();
    const stay: PdfStaySlot = extras?.stay ?? { kind: "no-hotel", message: FALLBACK_NO_HOTEL };
    const flight: PdfFlightSlot = extras?.flight ?? { kind: "no-flights-for-dates", message: FALLBACK_NO_FLIGHTS };
    drawStaySection(c, reg, summaryUsed, stay, images?.stay, money);
    drawFlightSection(c, flight, money);
    summaryStream = summary + "\n" + c.build();
  }
  const coverStream = coverContent(title, route, days, pricing, money, { reg, used: coverUsed, img: images?.hero });
  const dayPageList = dayInfo.flatMap((x) => dayPages(x.d, x.di, x.L, x.thumbs, reg, money));
  const creditStreams = creditsPages(reg.drawnCredits);
  const streams: string[] = withFooters([coverStream, ...dayPageList.map((p) => p.stream), summaryStream, ...creditStreams]);
  const pageXObjects: Array<Set<string>> = [coverUsed, ...dayPageList.map((p) => p.used), summaryUsed, ...creditStreams.map(() => new Set<string>())];
  const imageBase = 5 + streams.length * 2;
  const xobjIds = new Map([...reg.xobjectIds].map(([n, i]) => [n, i + imageBase] as [string, number]));
  const imageObjects = new Map([...reg.objects].map(([i, o]) => [i + imageBase, o] as [number, ImageObject]));

  const objects: string[] = [];
  const pageIds = streams.map((_, i) => 5 + i * 2);
  const contentIds = streams.map((_, i) => 6 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Kids [" + pageIds.map((id) => id + " 0 R").join(" ") + "] /Count " + pageIds.length + " >>";
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  streams.forEach((s, index) => {
    const pageId = pageIds[index];
    const contentId = contentIds[index];
    const used = [...pageXObjects[index]];
    const xo = used.length ? " /XObject << " + used.map((n) => "/" + n + " " + xobjIds.get(n) + " 0 R").join(" ") + " >>" : "";
    objects[pageId] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + PAGE_W + " " + PAGE_H + "] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>" + xo + " >> /Contents " + contentId + " 0 R >>";
    objects[contentId] = "<< /Length " + s.length + " >>\nstream\n" + s + "\nendstream";
  });

  for (const id of imageObjects.keys()) objects[id] = "";

  const w = new PdfWriter();
  w.text("%PDF-1.4\n");
  const offsets = [0];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = w.offset;
    const img = imageObjects.get(id);
    if (img) {
      w.text(id + " 0 obj\n" + img.dict + "\nstream\n");
      w.bytes(img.streamBytes);
      w.text("\nendstream\nendobj\n");
    } else {
      w.text(id + " 0 obj\n" + objects[id] + "\nendobj\n");
    }
  }
  const xref = w.offset;
  w.text("xref\n0 " + objects.length + "\n0000000000 65535 f \n");
  for (let id = 1; id < objects.length; id++)
    w.text(String(offsets[id]).padStart(10, "0") + " 00000 n \n");
  w.text("trailer\n<< /Size " + objects.length + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF");
  return w.finish();
}
