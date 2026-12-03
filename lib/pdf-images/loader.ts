/**
 * PDF Image_Loader (browser-only; every dependency is injectable for tests).
 * Requirements: 1.6, 1.7, 3.1, 3.2, 3.3, 3.6, 4.7, 5.1, 9.1, 9.2, 9.6-9.13.
 *
 * Takes the LoadPlan (references the app already rendered), fetches each image
 * once as a Blob (4 s per image, 12 s overall, at most 4 in flight), converts it
 * to JPEG and returns ItineraryImages. It never throws: every failure yields a
 * missing slot. Requests only go same-origin (/api/image, /api/place-photo) or to
 * allowlisted Wikimedia hosts; no request carries the Google key.
 */

import type { Credit, DayImages, ItineraryImages, PdfImage } from "../pdf";
import type { SizeClass } from "../wiki-image-policy";
import { buildCredit } from "./credits";
import { convertToPdfImage, type ConvertDeps, type ConvertOptions, type ConvertResult } from "./convert";
import type { LoadPlan, PhotoSource } from "./plan";
import { LONG_EDGE_CAPS, type ImageSlot } from "./sizing";
import {
  buildPlacePhotoUrl,
  classifyProvenance,
  isAllowedPdfImageUrl as isAllowedResultUrl,
  isPermittedRequest,
  type Provenance,
} from "./sources";

export interface LoadBudgets {
  perImageMs: number;
  overallMs: number;
  maxConcurrent: number;
}

export const DEFAULT_BUDGETS: LoadBudgets = { perImageMs: 4000, overallMs: 12000, maxConcurrent: 4 };

/**
 * A loaded image that still lacks a credit. Task 10.3 resolves these (it may set
 * `image.credit`); the loader only sets credits from data already in the plan or
 * in the /api/image response.
 */
export interface PendingCredit {
  image: PdfImage;
  provenance: Provenance;
  /** Photo resource name for Google Places images. */
  ref?: string;
  /** The URL that was requested. */
  url: string;
}

export interface LoadResult {
  images: ItineraryImages;
  /** Images with no credit yet (hook point for task 10.3). */
  pendingCredits: PendingCredit[];
}

type TimerHandle = unknown;

export interface LoaderDeps {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  setTimeout?: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout?: (h: TimerHandle) => void;
  now?: () => number;
  convert?: (
    source: Blob,
    opts: ConvertOptions,
    deps?: ConvertDeps,
  ) => Promise<ConvertResult>;
  convertDeps?: ConvertDeps;
  /** Page origin; absolute same-origin URLs are accepted and relative URLs are joined to it. */
  origin?: string;
  /** Used once when the session-resolved hero URL fails to load. */
  heroFallback?: { query: string; slot?: number; size?: SizeClass };
}

type SlotKind = ImageSlot | "stay";

interface SlotTask {
  slot: SlotKind;
  source: PhotoSource;
  assign: (image: PdfImage | null, meta: SlotMeta) => void;
  /** Hero only: fall back to a destination call when the resolved URL fails. */
  fallback?: { query: string; slot: number; size: SizeClass };
}

interface SlotMeta {
  provenance?: Provenance;
  ref?: string;
  url?: string;
  credit?: Credit;
}

interface Fetched {
  image: PdfImage;
  provenance: Provenance;
  url: string;
  ref?: string;
}

const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

export async function loadItineraryImages(
  plan: LoadPlan,
  budgets: LoadBudgets = DEFAULT_BUDGETS,
  deps: LoaderDeps = {},
): Promise<LoadResult> {
  const images: ItineraryImages = {};
  const pendingCredits: PendingCredit[] = [];
  try {
    return await run(plan, budgets, deps, images, pendingCredits);
  } catch {
    // Never throw: return whatever finished.
    return { images, pendingCredits };
  }
}

async function run(
  plan: LoadPlan,
  budgets: LoadBudgets,
  deps: LoaderDeps,
  images: ItineraryImages,
  pendingCredits: PendingCredit[],
): Promise<LoadResult> {
  const doFetch =
    deps.fetch ?? (typeof fetch === "function" ? (u: string, i?: RequestInit) => fetch(u, i) : undefined);
  const setT = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = deps.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const convert = deps.convert ?? convertToPdfImage;
  const origin = deps.origin;
  const maxConcurrent = Math.max(1, Math.floor(budgets.maxConcurrent) || 1);

  const master = new AbortController();
  let closed = false;

  // Results are collected here and only copied out when finished (or at timeout).
  const byDay = new Map<number, DayImages>();
  const finished: Array<() => void> = [];

  const cache = new Map<string, Promise<Fetched | null>>();

  const toRequestUrl = (u: string): string => (origin && u.startsWith("/") ? origin.replace(/\/$/, "") + u : u);

  /** Race a promise against an abort signal so a stalled step cannot hold a slot. */
  const raceAbort = <T>(p: Promise<T>, signal: AbortSignal): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (signal.aborted) return reject(new Error("aborted"));
      const onAbort = () => reject(new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      p.then(
        (v) => {
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });

  /** Runs `fn` with a per-image AbortController (4 s) linked to the master abort. */
  async function withImageSignal<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
    if (master.signal.aborted) return null;
    const ctl = new AbortController();
    const onMaster = () => ctl.abort();
    master.signal.addEventListener("abort", onMaster, { once: true });
    const timer = setT(() => ctl.abort(), budgets.perImageMs);
    try {
      return await raceAbort(fn(ctl.signal), ctl.signal);
    } catch {
      return null;
    } finally {
      clearT(timer);
      master.signal.removeEventListener("abort", onMaster);
    }
  }

  /** Fetch one image URL as a Blob and convert it. Cached per export by ref or URL. */
  function fetchImage(url: string, slot: SlotKind, ref?: string): Promise<Fetched | null> {
    const cacheKey = url;
    const hit = cache.get(cacheKey);
    if (hit) return hit;
    const p = (async (): Promise<Fetched | null> => {
      if (!doFetch) return null;
      if (!isPermittedRequest(url, origin, "GET") || !isAllowedResultUrlSafe(url, origin)) return null;
      const provenance = classifyProvenance(url, origin);
      if (!provenance) return null;
      // A place-photo URL that arrived without a plan ref (resolved URL or /api/image result)
      // still carries its photo resource name, so credits can be looked up for it.
      if (!ref && provenance === "google-places") {
        try {
          const r = new URL(url, "http://local.invalid").searchParams.get("ref");
          if (r) ref = r;
        } catch {
          /* no ref */
        }
      }
      const key = ref ?? url;
      const cap = LONG_EDGE_CAPS[slot === "stay" ? "thumbnail" : slot];
      return withImageSignal(async (signal) => {
        const init: RequestInit =
          provenance === "wikimedia" ? { mode: "cors", signal } : { mode: "same-origin", signal };
        const res = await doFetch(toRequestUrl(url), init);
        if (!res || !res.ok) return null;
        const ct = res.headers?.get?.("content-type");
        if (ct && !/^image\//i.test(ct)) return null;
        const blob = await res.blob();
        if (!blob || blob.size === 0) return null;
        const out = await convert(blob, { key, cap }, deps.convertDeps);
        if (!out.ok) return null;
        return { image: out.image, provenance, url, ...(ref ? { ref } : {}) };
      });
    })().catch(() => null);
    cache.set(cacheKey, p);
    return p;
  }

  /** One /api/image call with the same parameters useDestinationImage sends. */
  async function resolveDestination(
    query: string,
    slotNo: number,
    size: SizeClass,
  ): Promise<{ url: string; author?: string; licence?: string } | null> {
    if (!doFetch) return null;
    const params = new URLSearchParams({ kind: "destination", query, slot: String(slotNo), size });
    const apiUrl = `/api/image?${params.toString()}`;
    if (!isPermittedRequest(apiUrl, origin, "GET")) return null;
    return withImageSignal(async (signal) => {
      const res = await doFetch(toRequestUrl(apiUrl), { signal });
      if (!res || !res.ok) return null;
      const data = (await res.json()) as { url?: unknown; author?: unknown; licence?: unknown } | null;
      const url = data && typeof data.url === "string" ? data.url : "";
      if (!url) return null;
      return { url, author: optStr(data?.author), licence: optStr(data?.licence) };
    });
  }

  async function loadSource(task: SlotTask): Promise<void> {
    const { source, slot } = task;
    let fetched: Fetched | null = null;
    let credit: Credit | undefined;

    const viaDestination = async (q: { query: string; slot: number; size: SizeClass }) => {
      const r = await resolveDestination(q.query, q.slot, q.size);
      if (!r) return;
      fetched = await fetchImage(r.url, slot);
      if (fetched && fetched.provenance === "wikimedia" && (r.author || r.licence)) {
        credit = buildCredit("wikimedia", { author: r.author, licence: r.licence });
      }
    };

    if (source.kind === "places") {
      // Rebuild with the shared helper only to confirm the planner's URL has the app's shape.
      const url = source.url || buildPlacePhotoUrl(source.ref, 1200);
      fetched = await fetchImage(url, slot, source.ref);
      if (fetched && source.attribution) credit = buildCredit("google", { author: source.attribution });
    } else if (source.kind === "resolved-url") {
      fetched = await fetchImage(source.url, slot);
      if (!fetched && task.fallback) await viaDestination(task.fallback);
    } else {
      await viaDestination({ query: source.query, slot: source.slot, size: source.size });
    }

    if (closed || !fetched) {
      if (!closed) task.assign(null, {});
      return;
    }
    const f: Fetched = fetched;
    const image: PdfImage = credit ? { ...f.image, credit } : { ...f.image };
    task.assign(image, {
      provenance: f.provenance,
      url: f.url,
      ...(f.ref ? { ref: f.ref } : {}),
      ...(credit ? { credit } : {}),
    });
  }

  // Credit resolution. Lookups use their own queue (also max `maxConcurrent` in
  // flight) so they never occupy an image slot, and start as soon as an image
  // lands, in parallel with the remaining image loads. De-duplicated by ref.
  const creditCtl = new AbortController();
  const CREDIT_MS = 5000;
  const creditWaiters: Array<() => void> = [];
  let creditActive = 0;
  const acquireCredit = (): Promise<void> =>
    creditActive < maxConcurrent
      ? (creditActive++, Promise.resolve())
      : new Promise<void>((r) => creditWaiters.push(r));
  const releaseCredit = () => {
    const w = creditWaiters.shift();
    if (w) w();
    else creditActive--;
  };
  const attributionByRef = new Map<string, Promise<string | null>>();
  const creditJobs: Promise<void>[] = [];

  function lookupAttribution(ref: string): Promise<string | null> {
    const hit = attributionByRef.get(ref);
    if (hit) return hit;
    const p = (async (): Promise<string | null> => {
      if (!doFetch) return null;
      const apiUrl = `/api/place-photo/attribution?ref=${encodeURIComponent(ref)}`;
      if (!isPermittedRequest(apiUrl, origin, "GET")) return null;
      await acquireCredit();
      const ctl = new AbortController();
      const onMaster = () => ctl.abort();
      creditCtl.signal.addEventListener("abort", onMaster, { once: true });
      if (creditCtl.signal.aborted) ctl.abort();
      const timer = setT(() => ctl.abort(), CREDIT_MS);
      try {
        return await raceAbort(
          (async () => {
            const res = await doFetch(toRequestUrl(apiUrl), { mode: "same-origin", signal: ctl.signal });
            if (!res || !res.ok) return null;
            const data = (await res.json()) as { credit?: unknown } | null;
            return optStr(data?.credit) ?? null;
          })(),
          ctl.signal,
        );
      } catch {
        return null;
      } finally {
        clearT(timer);
        creditCtl.signal.removeEventListener("abort", onMaster);
        releaseCredit();
      }
    })().catch(() => null);
    attributionByRef.set(ref, p);
    return p;
  }

  const fallbackCredit = (p: PendingCredit): Credit =>
    buildCredit(p.provenance === "wikimedia" ? "wikimedia" : "google");

  function resolveCredit(p: PendingCredit): void {
    if (p.provenance === "google-places" && p.ref) {
      creditJobs.push(
        lookupAttribution(p.ref).then((text) => {
          if (!p.image.credit) {
            p.image.credit = text ? buildCredit("google", { author: text }) : fallbackCredit(p);
          }
        }),
      );
    } else {
      p.image.credit = fallbackCredit(p);
    }
  }

  // Build tasks from the plan.
  const tasks: SlotTask[] = [];
  const record = (image: PdfImage | null, meta: SlotMeta) => {
    if (image && !image.credit && meta.provenance && meta.url) {
      const entry: PendingCredit = {
        image,
        provenance: meta.provenance,
        url: meta.url,
        ...(meta.ref ? { ref: meta.ref } : {}),
      };
      pendingCredits.push(entry);
      resolveCredit(entry);
    }
  };
  const dayEntry = (day: number): DayImages => {
    let e = byDay.get(day);
    if (!e) {
      e = {};
      byDay.set(day, e);
    }
    return e;
  };

  if (plan?.hero) {
    const fb = deps.heroFallback
      ? { query: deps.heroFallback.query, slot: deps.heroFallback.slot ?? 0, size: deps.heroFallback.size ?? ("card" as SizeClass) }
      : undefined;
    tasks.push({
      slot: "hero",
      source: plan.hero,
      ...(fb ? { fallback: fb } : {}),
      assign: (img, meta) => {
        if (!img) return;
        images.hero = img;
        record(img, meta);
      },
    });
  }
  if (plan?.stay) {
    tasks.push({
      slot: "stay",
      source: plan.stay,
      assign: (img, meta) => {
        if (!img) return;
        images.stay = img;
        record(img, meta);
      },
    });
  }
  for (const d of Array.isArray(plan?.days) ? plan.days : []) {
    if (d.header) {
      tasks.push({
        slot: "dayHeader",
        source: d.header,
        assign: (img, meta) => {
          if (!img) return;
          dayEntry(d.day).header = img;
          record(img, meta);
        },
      });
    }
    for (const s of d.stops ?? []) {
      tasks.push({
        slot: "thumbnail",
        source: s.source,
        assign: (img, meta) => {
          if (!img) return;
          const e = dayEntry(d.day);
          (e.stops ??= []).push({ activityIndex: s.activityIndex, image: img });
          record(img, meta);
        },
      });
    }
  }

  // Queue: at most maxConcurrent in flight; each task never rejects.
  let next = 0;
  const worker = async () => {
    while (!closed && !master.signal.aborted) {
      const i = next++;
      if (i >= tasks.length) return;
      try {
        await loadSource(tasks[i]);
      } catch {
        /* missing */
      }
    }
  };
  const workers = Array.from({ length: Math.min(maxConcurrent, tasks.length) }, () => worker());
  const allDone = Promise.all(workers).then(() => undefined);

  let overallTimer: TimerHandle;
  const overall = new Promise<void>((resolve) => {
    overallTimer = setT(() => {
      master.abort();
      creditCtl.abort();
      resolve();
    }, budgets.overallMs);
  });

  try {
    await Promise.race([allDone, overall]);
    // Image loading is done (or the budget expired): wait for credits within
    // the same 12 s budget; the overall timer aborts any still in flight.
    const credits = Promise.all(creditJobs).then(() => undefined);
    await Promise.race([credits, overall]);
  } finally {
    closed = true;
    clearT(overallTimer);
    master.abort();
    creditCtl.abort();
  }
  void finished;

  // Anything still without a credit gets the source fallback; nothing stays pending.
  for (const p of pendingCredits) {
    if (!p.image.credit) p.image.credit = fallbackCredit(p);
  }
  pendingCredits.length = 0;

  // Finalise: sorted stops, only days that gained something.
  for (const e of byDay.values()) e.stops?.sort((a, b) => a.activityIndex - b.activityIndex);
  if (byDay.size > 0) images.byDay = byDay;
  return { images, pendingCredits };
}

function isAllowedResultUrlSafe(url: string, origin?: string): boolean {
  try {
    if (isAllowedResultUrl(url)) return true;
    // Absolute same-origin place-photo URL (isAllowedResultUrl only knows the relative shape).
    if (origin && url.startsWith(origin.replace(/\/$/, "") + "/")) {
      const rel = url.slice(origin.replace(/\/$/, "").length);
      return isAllowedResultUrl(rel);
    }
    return false;
  } catch {
    return false;
  }
}
