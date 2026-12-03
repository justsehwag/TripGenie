/**
 * Pure PDF layout helpers. No DOM, network or other imports.
 * Task 2.2 adds layoutCover and layoutDay below.
 */

export type FitMode = "cover" | "contain";

export interface Rect { x: number; y: number; w: number; h: number }

/**
 * Uniformly scales an image of size (w,h) and centres it on `slot`.
 * - cover: result fully covers the slot (may extend beyond it; caller clips).
 * - contain: result lies fully inside the slot.
 * Pure; does not mutate inputs.
 */
export function fitImage(w: number, h: number, slot: Rect, mode: FitMode): Rect {
  const sx = slot.w / w;
  const sy = slot.h / h;
  const scale = mode === "cover" ? Math.max(sx, sy) : Math.min(sx, sy);
  const rw = w * scale;
  const rh = h * scale;
  return {
    x: slot.x + (slot.w - rw) / 2,
    y: slot.y + (slot.h - rh) / 2,
    w: rw,
    h: rh,
  };
}

// ---------------------------------------------------------------------------
// Page geometry (mirrors the constants in lib/pdf.ts; duplicated so this
// module stays import-free and pure).
// ---------------------------------------------------------------------------

export const LAYOUT_PAGE_W = 612;
export const LAYOUT_PAGE_H = 792;
export const LAYOUT_M = 54;
/** Height of the branded top chrome band (emerald + orange stripe). */
const CHROME_H = 44;
const COVER_BAND_H = 340;
const DAY_HEADER_H = 78;
const CONT_HEADER_H = 40;
/** Lowest y a stop row may reach (above the day estimate box). */
const ROW_BOTTOM = 70;
const ROW_GAP = 6;
const ROW_PAD_Y = 14;
const LINE_H = 12;
const MAX_TEXT_LINES = 8;
const TEXT_X_OFFSET = 64;
const COST_COL_W = 78;
const COL_GAP = 6;
const THUMB_SIZE = 56;
const CHAR_W = 9.5 * 0.55;

export interface CoverLayout {
  /** Hero photo slot (below the top chrome, full bleed). */
  hero: Rect;
  /** First title baseline; later lines step down by titleLineHeight. */
  titleBaseline: number;
  titleLineHeight: number;
  titleLines: string[];
  totalsCard: Rect;
}

export interface DayRowLayout {
  /** Index into day.activities. */
  activityIndex: number;
  /** 0-based page this row is drawn on. */
  page: number;
  /** Full row background box. */
  box: Rect;
  /** Area reserved for the stop's wrapped text; never intersects `thumb`. */
  textBlock: Rect;
  /** Max characters per wrapped text line for textBlock. */
  wrapChars: number;
  /** Number of text lines (capped) the row was sized for. */
  lines: number;
  /** Marker centre on the timeline. */
  marker: { x: number; y: number };
  /** Cost column. */
  costBox: Rect;
  thumb?: Rect;
}

export interface DayLayout {
  /** Day header band / photo slot on the first page. */
  header: Rect;
  /** Header band on continuation pages. */
  continuationHeader: Rect;
  timelineX: number;
  rows: DayRowLayout[];
  /** Continuous timeline line per page: x = timelineX, from y0 up to y1. */
  timelineSpans: Array<{ page: number; y0: number; y1: number }>;
  /** Total pages needed for the day (>= 1). Rows per page: see rows[].page. */
  pageCount: number;
  /** Row counts per page, index-aligned with pages. */
  rowsPerPage: number[];
}

interface LayoutActivity { title?: string; description?: string }
interface LayoutDay { activities: ReadonlyArray<LayoutActivity> }

function wrapCount(text: string, max: number): number {
  const words = text.split(/\s+/).filter(Boolean);
  let lines = 0;
  let cur = 0;
  for (const w0 of words) {
    let w = w0;
    while (w.length > max) {
      if (cur > 0) { lines++; cur = 0; }
      lines++;
      w = w.slice(max);
    }
    if (cur === 0) cur = w.length;
    else if (cur + 1 + w.length <= max) cur += 1 + w.length;
    else { lines++; cur = w.length; }
  }
  if (cur > 0) lines++;
  return Math.max(1, lines);
}

function wrapLines(text: string, max: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const w0 of text.split(/\s+/).filter(Boolean)) {
    let w = w0;
    while (w.length > max) {
      if (cur) { out.push(cur); cur = ""; }
      out.push(w.slice(0, max));
      w = w.slice(max);
    }
    if (!cur) cur = w;
    else if (cur.length + 1 + w.length <= max) cur += " " + w;
    else { out.push(cur); cur = w; }
  }
  if (cur) out.push(cur);
  return out;
}

/** Pure. Cover page geometry from page constants and the title. */
export function layoutCover(days: ReadonlyArray<unknown>, title: string): CoverLayout {
  void days.length; // content count does not move cover geometry; read only
  const bandBottom = LAYOUT_PAGE_H - COVER_BAND_H;
  const chromeBottom = LAYOUT_PAGE_H - 28;
  return {
    hero: { x: 0, y: bandBottom, w: LAYOUT_PAGE_W, h: chromeBottom - bandBottom },
    titleBaseline: LAYOUT_PAGE_H - 140,
    titleLineHeight: 34,
    titleLines: wrapLines(String(title ?? ""), 26).slice(0, 2),
    totalsCard: { x: LAYOUT_M, y: 232, w: LAYOUT_PAGE_W - 2 * LAYOUT_M, h: 168 },
  };
}

/**
 * Pure. Day page geometry, including pagination of rows across pages.
 * Thumbnails go to activities listed in `thumbActivityIndices`; when omitted,
 * the first `thumbCount` activities get one (callers pass the real indices
 * of photographed stops, already capped by the Image_Loader).
 */
export function layoutDay(
  day: LayoutDay,
  hasHeaderImage: boolean,
  thumbCount: number,
  thumbActivityIndices?: ReadonlyArray<number>,
): DayLayout {
  void hasHeaderImage; // header slot geometry is identical with or without a photo
  const acts = day.activities;
  const thumbSet = new Set<number>(
    thumbActivityIndices
      ? thumbActivityIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < acts.length)
      : Array.from({ length: Math.max(0, Math.min(Math.floor(thumbCount) || 0, acts.length)) }, (_, i) => i),
  );

  const headY = LAYOUT_PAGE_H - CHROME_H - DAY_HEADER_H;
  const header: Rect = { x: 0, y: headY, w: LAYOUT_PAGE_W, h: DAY_HEADER_H };
  const contY = LAYOUT_PAGE_H - CHROME_H - CONT_HEADER_H;
  const continuationHeader: Rect = { x: 0, y: contY, w: LAYOUT_PAGE_W, h: CONT_HEADER_H };
  const timelineX = LAYOUT_M - 10;

  const rowW = LAYOUT_PAGE_W - 2 * LAYOUT_M;
  const textX = LAYOUT_M + TEXT_X_OFFSET;
  const costX = LAYOUT_PAGE_W - LAYOUT_M - COST_COL_W;
  const thumbX = costX - COL_GAP - THUMB_SIZE;

  const rows: DayRowLayout[] = [];
  const rowsPerPage: number[] = [0];
  let page = 0;
  let top = headY - 16;

  for (let i = 0; i < acts.length; i++) {
    const a = acts[i] || {};
    const hasThumb = thumbSet.has(i);
    const textRight = (hasThumb ? thumbX : costX) - COL_GAP;
    const textW = textRight - textX;
    const wrapChars = Math.max(8, Math.floor(textW / CHAR_W));
    const lines = Math.min(MAX_TEXT_LINES, wrapCount((a.title || "") + " - " + (a.description || ""), wrapChars));
    let h = ROW_PAD_Y + lines * LINE_H;
    if (hasThumb) h = Math.max(h, THUMB_SIZE + 8);

    if (top - h < ROW_BOTTOM && rowsPerPage[page] > 0) {
      page++;
      rowsPerPage.push(0);
      top = contY - 16;
    }
    const by = top - h;
    const box: Rect = { x: LAYOUT_M, y: by, w: rowW, h };
    rows.push({
      activityIndex: i,
      page,
      box,
      textBlock: { x: textX, y: by, w: textW, h },
      wrapChars,
      lines,
      marker: { x: timelineX, y: by + h / 2 },
      costBox: { x: costX, y: by, w: COST_COL_W, h },
      thumb: hasThumb ? { x: thumbX, y: by + (h - THUMB_SIZE) / 2, w: THUMB_SIZE, h: THUMB_SIZE } : undefined,
    });
    rowsPerPage[page]++;
    top = by - ROW_GAP;
  }

  const timelineSpans: DayLayout["timelineSpans"] = [];
  for (let p = 0; p <= page; p++) {
    const pr = rows.filter((r) => r.page === p);
    if (!pr.length) continue;
    timelineSpans.push({
      page: p,
      y0: Math.min(...pr.map((r) => r.marker.y)),
      y1: Math.max(...pr.map((r) => r.marker.y)),
    });
  }

  return { header, continuationHeader, timelineX, rows, timelineSpans, pageCount: page + 1, rowsPerPage };
}
