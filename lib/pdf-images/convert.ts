/**
 * Browser-only canvas re-encoder: any decodable image -> baseline JPEG PdfImage.
 * Never throws; every failure (decode error, tainted canvas SecurityError,
 * invalid JPEG output) is returned as { ok: false }.
 * Requirements 4.6, 5.1, 5.2, 9.12.
 */

import type { Credit, PdfImage } from "../pdf";
import { parseJpeg } from "../pdf-jpeg";
import { JPEG_QUALITY, targetLongEdge } from "./sizing";

export type ConvertSource = Blob | string;

export interface ConvertOptions {
  /** Stable de-duplication key for the resulting PdfImage. */
  key: string;
  /** Long-edge cap for the slot (1600 / 1200 / 480). */
  cap: number;
  credit?: Credit;
}

export type ConvertResult =
  | { ok: true; image: PdfImage }
  | { ok: false; reason: string };

/** Decoded image the converter can draw. */
export interface DecodedImage {
  width: number;
  height: number;
  draw: (ctx: ConvertContext, w: number, h: number) => void;
  close?: () => void;
}

export interface ConvertContext {
  fillStyle: unknown;
  fillRect: (x: number, y: number, w: number, h: number) => void;
  drawImage: (img: never, x: number, y: number, w: number, h: number) => void;
}

export interface ConvertCanvas {
  getContext: () => ConvertContext | null;
  /** Encodes to JPEG at the given quality; resolves null on failure. */
  toJpegBlob: (quality: number) => Promise<Blob | null>;
}

export interface ConvertDeps {
  createImageBitmap?: (blob: Blob) => Promise<{
    width: number;
    height: number;
    close?: () => void;
  }>;
  /** Creates a canvas of the given pixel size. */
  createCanvas?: (width: number, height: number) => ConvertCanvas | null;
  /** Image constructor for the <img crossOrigin="anonymous"> fallback. */
  ImageCtor?: new () => {
    crossOrigin: string | null;
    src: string;
    onload: ((ev?: unknown) => void) | null;
    onerror: ((ev?: unknown) => void) | null;
    naturalWidth: number;
    naturalHeight: number;
    width: number;
    height: number;
  };
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
}

const fail = (reason: string): ConvertResult => ({ ok: false, reason });

function describe(e: unknown): string {
  if (e && typeof e === "object") {
    const name = (e as { name?: unknown }).name;
    const msg = (e as { message?: unknown }).message;
    return [name, msg].filter((s) => typeof s === "string" && s).join(": ") || "error";
  }
  return String(e);
}

function defaultCreateCanvas(w: number, h: number): ConvertCanvas | null {
  if (typeof OffscreenCanvas !== "undefined") {
    const c = new OffscreenCanvas(w, h);
    return {
      getContext: () => c.getContext("2d") as unknown as ConvertContext | null,
      toJpegBlob: (q) => c.convertToBlob({ type: "image/jpeg", quality: q }),
    };
  }
  if (typeof document !== "undefined") {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    return {
      getContext: () => c.getContext("2d") as unknown as ConvertContext | null,
      toJpegBlob: (q) =>
        new Promise<Blob | null>((resolve, reject) => {
          try {
            c.toBlob((b) => resolve(b), "image/jpeg", q);
          } catch (e) {
            reject(e);
          }
        }),
    };
  }
  return null;
}

function loadImgElement(
  src: string,
  deps: ConvertDeps,
): Promise<{ img: { naturalWidth: number; naturalHeight: number; width: number; height: number } }> {
  const Ctor =
    deps.ImageCtor ??
    (typeof Image !== "undefined" ? (Image as unknown as NonNullable<ConvertDeps["ImageCtor"]>) : undefined);
  if (!Ctor) return Promise.reject(new Error("no Image constructor"));
  return new Promise((resolve, reject) => {
    const img = new Ctor();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve({ img });
    img.onerror = () => reject(new Error("image load failed"));
    img.src = src;
  });
}

async function decode(source: ConvertSource, deps: ConvertDeps): Promise<DecodedImage> {
  const cib =
    deps.createImageBitmap ??
    (typeof createImageBitmap === "function"
      ? (createImageBitmap as unknown as NonNullable<ConvertDeps["createImageBitmap"]>)
      : undefined);

  let blob: Blob | null = typeof source === "string" ? null : source;
  if (cib && !blob && typeof source === "string" && typeof fetch === "function") {
    // A URL source: fetch with CORS so a non-CORS response rejects instead of tainting.
    try {
      const res = await fetch(source, { mode: "cors" });
      if (res.ok) blob = await res.blob();
    } catch {
      /* fall through to <img> */
    }
  }

  if (cib && blob) {
    try {
      const bmp = await cib(blob);
      return {
        width: bmp.width,
        height: bmp.height,
        draw: (ctx, w, h) => ctx.drawImage(bmp as never, 0, 0, w, h),
        close: () => bmp.close?.(),
      };
    } catch {
      /* fall back to <img> */
    }
  }

  const create = deps.createObjectURL ?? (typeof URL !== "undefined" ? (b: Blob) => URL.createObjectURL(b) : undefined);
  const revoke = deps.revokeObjectURL ?? (typeof URL !== "undefined" ? (u: string) => URL.revokeObjectURL(u) : undefined);
  let objectUrl: string | null = null;
  let src: string;
  if (typeof source === "string") {
    src = source;
  } else {
    if (!create) throw new Error("no createObjectURL");
    objectUrl = create(source);
    src = objectUrl;
  }
  try {
    const { img } = await loadImgElement(src, deps);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    return {
      width,
      height,
      draw: (ctx, w, h) => ctx.drawImage(img as never, 0, 0, w, h),
    };
  } finally {
    if (objectUrl && revoke) revoke(objectUrl);
  }
}

/**
 * Decodes `source`, scales it down (never up) so its long edge is at most
 * `opts.cap`, flattens it onto white, encodes JPEG at JPEG_QUALITY and
 * validates the bytes with parseJpeg. Never throws.
 */
export async function convertToPdfImage(
  source: ConvertSource,
  opts: ConvertOptions,
  deps: ConvertDeps = {},
): Promise<ConvertResult> {
  let decoded: DecodedImage | null = null;
  try {
    decoded = await decode(source, deps);
    const srcW = decoded.width;
    const srcH = decoded.height;
    if (!(srcW > 0) || !(srcH > 0)) return fail("empty image");

    const srcLong = Math.max(srcW, srcH);
    const long = targetLongEdge(srcLong, opts.cap);
    if (long <= 0) return fail("invalid size");
    const scale = long / srcLong;
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));

    const canvas = (deps.createCanvas ?? defaultCreateCanvas)(w, h);
    if (!canvas) return fail("no canvas available");
    const ctx = canvas.getContext();
    if (!ctx) return fail("no 2d context");

    // JPEG has no alpha: paint white first so transparent pixels are not black.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    decoded.draw(ctx, w, h);

    const out = await canvas.toJpegBlob(JPEG_QUALITY);
    if (!out) return fail("encode failed");
    const bytes = new Uint8Array(await out.arrayBuffer());
    const info = parseJpeg(bytes);
    if (!info) return fail("invalid jpeg output");

    const image: PdfImage = {
      bytes,
      width: info.width,
      height: info.height,
      key: opts.key,
      ...(opts.credit ? { credit: opts.credit } : {}),
    };
    return { ok: true, image };
  } catch (e) {
    // Includes SecurityError from a tainted canvas (Requirement 9.12).
    return fail(describe(e));
  } finally {
    try {
      decoded?.close?.();
    } catch {
      /* ignore */
    }
  }
}
