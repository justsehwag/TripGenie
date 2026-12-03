import { describe, expect, it } from "vitest";
import { loadItineraryImages, type LoaderDeps } from "../lib/pdf-images/loader";
import { parseJpeg } from "../lib/pdf-jpeg";
import type { LoadPlan } from "../lib/pdf-images/plan";
import type { PdfImage } from "../lib/pdf";

const REF1 = "places/p1/photos/a1";
const REF2 = "places/p2/photos/a2";
const WIKI = "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Paris.jpg/800px-Paris.jpg";
const WIKI2 = "https://upload.wikimedia.org/wikipedia/commons/thumb/c/cd/Louvre.jpg/800px-Louvre.jpg";
const ph = (ref: string, w: number) => `/api/place-photo?ref=${encodeURIComponent(ref)}&w=${w}`;

function makeJpeg(): Uint8Array {
  const sof = [8, 0, 20, 0, 30, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0];
  const len = sof.length + 2;
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, len >> 8, len & 255, ...sof, 0xff, 0xda, 0, 2, 0x12, 0x34, 0xff, 0xd9]);
}

const convert: NonNullable<LoaderDeps["convert"]> = async (_blob, opts) => {
  const bytes = makeJpeg();
  const info = parseJpeg(bytes)!;
  const image: PdfImage = { bytes, width: info.width, height: info.height, key: opts.key };
  return { ok: true, image };
};

type Handler = (url: string) => Response | Promise<Response> | null;

function setup(handler: Handler = () => null) {
  const calls: string[] = [];
  const fetchFn = async (url: string): Promise<Response> => {
    calls.push(url);
    const custom = await handler(url);
    if (custom) return custom;
    if (url.startsWith("/api/place-photo/attribution")) return Response.json({ credit: null });
    return new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200, headers: { "content-type": "image/jpeg" } });
  };
  const deps: LoaderDeps = { fetch: fetchFn, convert };
  return { calls, deps };
}

const hasKey = (u: string) => /key=|AIza/i.test(u);
function assertPermitted(calls: string[]) {
  for (const u of calls) {
    expect(hasKey(u)).toBe(false);
    if (u.startsWith("/")) {
      const path = u.split("?")[0];
      expect(["/api/image", "/api/place-photo", "/api/place-photo/attribution"]).toContain(path);
    } else {
      expect(new URL(u).hostname).toBe("upload.wikimedia.org");
    }
  }
}

const planWith = (p: Partial<LoadPlan>): LoadPlan => ({ days: [], ...p });

describe("loadItineraryImages", () => {
  it("rejects non-allowlisted URLs with zero requests and marks slots missing", async () => {
    const { calls, deps } = setup();
    const bad = [
      "https://evil.example.com/x.jpg",
      "http://upload.wikimedia.org/x.jpg",
      "/api/place-photo?ref=bogus&w=160",
      "/api/other?x=1",
      "//evil.example.com/a.jpg",
    ];
    const plan = planWith({
      hero: { kind: "resolved-url", url: bad[0] },
      stay: { kind: "resolved-url", url: bad[1] },
      days: [
        {
          day: 1,
          header: { kind: "resolved-url", url: bad[2] },
          stops: [
            { activityIndex: 0, source: { kind: "resolved-url", url: bad[3] } },
            { activityIndex: 1, source: { kind: "resolved-url", url: bad[4] } },
          ],
        },
      ],
    });
    const { images } = await loadItineraryImages(plan, undefined, deps);
    expect(calls).toEqual([]);
    expect(images.hero).toBeUndefined();
    expect(images.stay).toBeUndefined();
    expect(images.byDay).toBeUndefined();
  });

  it("reuses one request for the same URL and fetches again for a different width", async () => {
    const { calls, deps } = setup();
    const url = ph(REF1, 160);
    const plan = planWith({
      days: [
        {
          day: 1,
          stops: [
            { activityIndex: 0, source: { kind: "places", ref: REF1, url } },
            { activityIndex: 1, source: { kind: "places", ref: REF1, url } },
          ],
        },
        { day: 2, stops: [{ activityIndex: 0, source: { kind: "places", ref: REF1, url } }] },
      ],
    });
    const { images } = await loadItineraryImages(plan, undefined, deps);
    expect(calls.filter((c) => c === url)).toHaveLength(1);
    expect(images.byDay?.get(1)?.stops).toHaveLength(2);
    expect(images.byDay?.get(2)?.stops).toHaveLength(1);

    const second = setup();
    const plan2 = planWith({
      hero: { kind: "resolved-url", url: ph(REF1, 1600) },
      days: [{ day: 1, header: { kind: "places", ref: REF1, url: ph(REF1, 1280) }, stops: [] }],
    });
    await loadItineraryImages(plan2, undefined, second.deps);
    expect(second.calls.filter((c) => c.startsWith("/api/place-photo?"))).toHaveLength(2);
    // The attribution lookup for the same ref is also made once.
    expect(second.calls.filter((c) => c.startsWith("/api/place-photo/attribution"))).toHaveLength(1);
  });

  it("makes zero /api/image calls when the hero URL was resolved in the session", async () => {
    const { calls, deps } = setup();
    const { images } = await loadItineraryImages(planWith({ hero: { kind: "resolved-url", url: WIKI } }), undefined, deps);
    expect(calls).toEqual([WIKI]);
    expect(calls.some((c) => c.startsWith("/api/image"))).toBe(false);
    expect(images.hero).toBeDefined();
  });

  it("calls /api/image once with the destination parameters when no hero is resolved", async () => {
    const { calls, deps } = setup((u) => (u.startsWith("/api/image") ? Response.json({ url: WIKI, author: "Jane", licence: "CC BY 4.0" }) : null));
    const { images } = await loadItineraryImages(
      planWith({ hero: { kind: "destination", query: "Paris", slot: 0, size: "card" } }),
      undefined,
      deps,
    );
    const api = calls.filter((c) => c.startsWith("/api/image"));
    expect(api).toHaveLength(1);
    const q = new URL(api[0], "http://x").searchParams;
    expect(q.get("kind")).toBe("destination");
    expect(q.get("query")).toBe("Paris");
    expect(q.get("slot")).toBe("0");
    expect(q.get("size")).toBe("card");
    expect(images.hero?.credit).toEqual({ text: "Photo: Jane, CC BY 4.0 / Wikimedia Commons", source: "wikimedia" });
    assertPermitted(calls);
  });

  it("falls back once to /api/image when the session-resolved hero URL fails", async () => {
    const { calls, deps } = setup((u) => {
      if (u === WIKI) return new Response("gone", { status: 404 });
      if (u.startsWith("/api/image")) return Response.json({ url: WIKI2 });
      return null;
    });
    const { images } = await loadItineraryImages(planWith({ hero: { kind: "resolved-url", url: WIKI } }), undefined, {
      ...deps,
      heroFallback: { query: "Paris" },
    });
    expect(calls.filter((c) => c.startsWith("/api/image"))).toHaveLength(1);
    expect(calls).toContain(WIKI2);
    expect(images.hero).toBeDefined();
    // No author or licence: source-name credit.
    expect(images.hero?.credit).toEqual({ text: "Wikimedia Commons", source: "wikimedia" });
  });

  it("decides provenance by URL shape, not endpoint", async () => {
    // /api/image returns a place-photo URL: treated as Google Places (attribution lookup happens).
    const { calls, deps } = setup((u) => {
      if (u.startsWith("/api/image")) return Response.json({ url: ph(REF2, 800), author: "Ignored", licence: "Ignored" });
      if (u.startsWith("/api/place-photo/attribution")) return Response.json({ credit: "Sam" });
      return null;
    });
    const { images } = await loadItineraryImages(
      planWith({ hero: { kind: "destination", query: "Rome", slot: 0, size: "card" } }),
      undefined,
      deps,
    );
    expect(calls.some((c) => c.startsWith("/api/place-photo/attribution"))).toBe(true);
    expect(images.hero?.credit).toEqual({ text: "Photo: Sam / Google Maps", source: "google" });

    // A resolved Wikimedia URL is wikimedia: no attribution lookup.
    const w = setup();
    const r = await loadItineraryImages(planWith({ hero: { kind: "resolved-url", url: WIKI } }), undefined, w.deps);
    expect(w.calls.some((c) => c.includes("attribution"))).toBe(false);
    expect(r.images.hero?.credit?.source).toBe("wikimedia");
  });

  it("applies the plan attribution and the looked-up attribution as credits", async () => {
    const { calls, deps } = setup((u) => (u.includes("attribution") ? Response.json({ credit: "Alex" }) : null));
    const plan = planWith({
      days: [
        {
          day: 1,
          header: { kind: "places", ref: REF2, url: ph(REF2, 1280) },
          stops: [{ activityIndex: 0, source: { kind: "places", ref: REF1, url: ph(REF1, 160), attribution: "Pat" } }],
        },
      ],
    });
    const { images, pendingCredits } = await loadItineraryImages(plan, undefined, deps);
    expect(pendingCredits).toEqual([]);
    expect(images.byDay?.get(1)?.stops?.[0].image.credit?.text).toBe("Photo: Pat / Google Maps");
    expect(images.byDay?.get(1)?.header?.credit?.text).toBe("Photo: Alex / Google Maps");
    assertPermitted(calls);
  });

  it("uses 'Google Maps' when the attribution is null or the lookup fails", async () => {
    const nul = setup();
    const plan = planWith({ days: [{ day: 1, header: { kind: "places", ref: REF1, url: ph(REF1, 1280) }, stops: [] }] });
    const a = await loadItineraryImages(plan, undefined, nul.deps);
    expect(a.images.byDay?.get(1)?.header?.credit).toEqual({ text: "Google Maps", source: "google" });

    const failing = setup((u) => (u.includes("attribution") ? new Response("err", { status: 500 }) : null));
    const b = await loadItineraryImages(plan, undefined, failing.deps);
    expect(b.images.byDay?.get(1)?.header?.credit?.text).toBe("Google Maps");
  });

  it("uses 'Wikimedia Commons' for a Wikimedia image with no author or licence", async () => {
    const { deps } = setup();
    const { images } = await loadItineraryImages(planWith({ stay: { kind: "resolved-url", url: WIKI } }), undefined, deps);
    expect(images.stay?.credit).toEqual({ text: "Wikimedia Commons", source: "wikimedia" });
  });

  it("sends only permitted request kinds, without keys, and uses CORS for Wikimedia", async () => {
    const inits: Array<{ url: string; mode?: string }> = [];
    const { calls, deps } = setup();
    const baseFetch = deps.fetch!;
    deps.fetch = (u, init) => {
      inits.push({ url: u, mode: init?.mode });
      return baseFetch(u, init);
    };
    const plan = planWith({
      hero: { kind: "destination", query: "Paris", slot: 0, size: "card" },
      stay: { kind: "resolved-url", url: WIKI2 },
      days: [
        {
          day: 1,
          header: { kind: "places", ref: REF1, url: ph(REF1, 1280) },
          stops: [{ activityIndex: 0, source: { kind: "places", ref: REF2, url: ph(REF2, 160) } }],
        },
      ],
    });
    // /api/image default mock returns image bytes, not JSON, so hero ends up missing; that is fine here.
    await loadItineraryImages(plan, undefined, deps);
    assertPermitted(calls);
    expect(calls.length).toBeGreaterThan(0);
    expect(inits.find((i) => i.url === WIKI2)?.mode).toBe("cors");
  });

  it("marks the slot missing on a Wikimedia CORS or network failure and continues", async () => {
    const { calls, deps } = setup((u) => {
      if (u === WIKI) throw new TypeError("Failed to fetch");
      return null;
    });
    const plan = planWith({
      hero: { kind: "resolved-url", url: WIKI },
      days: [{ day: 1, stops: [{ activityIndex: 0, source: { kind: "places", ref: REF1, url: ph(REF1, 160) } }] }],
    });
    const { images } = await loadItineraryImages(plan, undefined, deps);
    expect(calls).toContain(WIKI);
    expect(images.hero).toBeUndefined();
    expect(images.byDay?.get(1)?.stops).toHaveLength(1);
  });
});
