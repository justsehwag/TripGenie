import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Task 9.7: attribution route. Always 200 with { credit }, credit null on every
// failure path, key only in the X-Goog-Api-Key request header. fetch is stubbed.

const KEY = "TEST_KEY_123";
const REF = "places/ChIJabc123/photos/AUy1YQ";

type Get = (req: NextRequest) => Promise<Response>;

function req(query: string): NextRequest {
  return new NextRequest(`http://localhost/api/place-photo/attribution${query}`);
}
const refQuery = (r: string) => `?ref=${encodeURIComponent(r)}`;

// Fresh module per test so the in-memory cache never leaks between tests.
async function loadGet(): Promise<Get> {
  vi.resetModules();
  return (await import("@/app/api/place-photo/attribution/route")).GET as Get;
}

function googleOk(photos: unknown[]) {
  return vi.fn(async () => new Response(JSON.stringify({ photos }), { status: 200 }));
}

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.GOOGLE_PLACES_API_KEY;
  process.env.GOOGLE_PLACES_API_KEY = KEY;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (saved === undefined) delete process.env.GOOGLE_PLACES_API_KEY;
  else process.env.GOOGLE_PLACES_API_KEY = saved;
});

async function expectNullCredit(res: Response): Promise<void> {
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(JSON.parse(text)).toEqual({ credit: null });
  expect(text).not.toContain(KEY);
  expect(JSON.stringify([...res.headers.entries()])).not.toContain(KEY);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
}

describe("GET /api/place-photo/attribution", () => {
  it("returns the credit with a public 24h cache header on success", async () => {
    const GET = await loadGet();
    const f = googleOk([
      { name: "places/ChIJabc123/photos/OTHER", authorAttributions: [{ displayName: "Someone Else" }] },
      { name: REF, authorAttributions: [{ displayName: "Jane Doe" }] },
    ]);
    vi.stubGlobal("fetch", f);
    const res = await GET(req(refQuery(REF)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ credit: "Jane Doe" });
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400");
  });

  it("requests Place Details with the photos field mask and the key only in a header", async () => {
    const GET = await loadGet();
    const f = googleOk([{ name: REF, authorAttributions: [{ displayName: "Jane Doe" }] }]);
    vi.stubGlobal("fetch", f);
    const res = await GET(req(refQuery(REF)));
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://places.googleapis.com/v1/places/ChIJabc123");
    expect(url).not.toContain(KEY);
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Goog-Api-Key"]).toBe(KEY);
    expect(headers["X-Goog-FieldMask"]).toBe("photos");
    expect(await res.text()).not.toContain(KEY);
    expect(JSON.stringify([...res.headers.entries()])).not.toContain(KEY);
  });

  it("credit null with no upstream call for a bad or missing ref", async () => {
    const GET = await loadGet();
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    await expectNullCredit(await GET(req("")));
    await expectNullCredit(await GET(req("?ref=")));
    await expectNullCredit(await GET(req("?ref=%20%20")));
    await expectNullCredit(await GET(req(refQuery("https://evil.example/x"))));
    await expectNullCredit(await GET(req(refQuery("places/a/photos/b/extra"))));
    await expectNullCredit(await GET(req(refQuery("places/a/photos/"))));
    await expectNullCredit(await GET(req(refQuery("../places/a/photos/b"))));
    expect(f).not.toHaveBeenCalled();
  });

  it("credit null with no upstream call when no key is configured", async () => {
    const GET = await loadGet();
    delete process.env.GOOGLE_PLACES_API_KEY;
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    await expectNullCredit(await GET(req(refQuery(REF))));
    expect(f).not.toHaveBeenCalled();
  });

  it("credit null when Google answers non-2xx, and the failure is not cached", async () => {
    const GET = await loadGet();
    const bad = vi.fn(async () => new Response(`denied key=${KEY}`, { status: 403 }));
    vi.stubGlobal("fetch", bad);
    await expectNullCredit(await GET(req(refQuery(REF))));
    const good = googleOk([{ name: REF, authorAttributions: [{ displayName: "Jane Doe" }] }]);
    vi.stubGlobal("fetch", good);
    const res = await GET(req(refQuery(REF)));
    expect(await res.json()).toEqual({ credit: "Jane Doe" });
    expect(good).toHaveBeenCalledTimes(1);
  });

  it("credit null when fetch rejects", async () => {
    const GET = await loadGet();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error(`boom ${KEY}`); }));
    await expectNullCredit(await GET(req(refQuery(REF))));
  });

  it("credit null when the upstream body is not valid JSON", async () => {
    const GET = await loadGet();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json", { status: 200 })));
    await expectNullCredit(await GET(req(refQuery(REF))));
  });

  it("credit null when Google does not answer within 5 seconds", async () => {
    const GET = await loadGet();
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      ),
    );
    const p = GET(req(refQuery(REF)));
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expectNullCredit(await p);
  });

  it("credit null (cacheable) when the photo is absent or has no author", async () => {
    const GET = await loadGet();
    vi.stubGlobal("fetch", googleOk([{ name: "places/ChIJabc123/photos/OTHER", authorAttributions: [{ displayName: "X" }] }]));
    let res = await GET(req(refQuery(REF)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ credit: null });

    const GET2 = await loadGet();
    vi.stubGlobal("fetch", googleOk([{ name: REF, authorAttributions: [] }]));
    res = await GET2(req(refQuery(REF)));
    expect(await res.json()).toEqual({ credit: null });
  });

  it("serves a repeat lookup from the in-memory cache without calling Google again", async () => {
    const GET = await loadGet();
    const f = googleOk([{ name: REF, authorAttributions: [{ displayName: "Jane Doe" }] }]);
    vi.stubGlobal("fetch", f);
    await GET(req(refQuery(REF)));
    const res = await GET(req(refQuery(REF)));
    expect(await res.json()).toEqual({ credit: "Jane Doe" });
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("never leaks the key in the body or headers of a success response", async () => {
    const GET = await loadGet();
    vi.stubGlobal("fetch", googleOk([{ name: REF, authorAttributions: [{ displayName: "Jane Doe" }] }]));
    const res = await GET(req(refQuery(REF)));
    expect(await res.text()).not.toContain(KEY);
    expect(JSON.stringify([...res.headers.entries()])).not.toContain(KEY);
  });
});
