import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetWikiImageBackoff } from "@/lib/wiki-image";
import { resetDestinationImageCache } from "@/lib/destination-image";

/**
 * Task 9.6 (Requirements 6.2, 9.10). The real route, resolver and destination
 * pipeline run end to end; only global fetch is stubbed. No live network.
 */

const FILE_TITLE = "File:Goa_beach_panorama.jpg";
const ORIGINAL = "https://upload.wikimedia.org/wikipedia/commons/a/ab/Goa_beach_panorama.jpg";

type Meta = { Artist?: { value: unknown } | null; LicenseShortName?: { value: unknown } | null } | undefined;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Wikipedia: no "Tourism in" page, one destination-page file with the given extmetadata. */
function wikiFetch(extmetadata: Meta, calls: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("prop=pageimages")) {
      return json({ query: { pages: [{ title: "Tourism in Goa", missing: true }] } });
    }
    if (url.includes("prop=images")) {
      return json({ query: { pages: [{ title: "Goa", images: [{ title: FILE_TITLE }] }] } });
    }
    if (url.includes("prop=imageinfo")) {
      return json({
        query: {
          pages: [
            {
              title: FILE_TITLE,
              imageinfo: [
                {
                  url: ORIGINAL,
                  width: 3000,
                  height: 2000,
                  mime: "image/jpeg",
                  ...(extmetadata ? { extmetadata } : {}),
                },
              ],
            },
          ],
        },
      });
    }
    return json({}, 500);
  }) as typeof fetch;
}

async function get(qs = "kind=destination&query=Goa&slot=0") {
  const { GET } = await import("@/app/api/image/route");
  const res = await GET(new NextRequest(`http://localhost/api/image?${qs}`));
  return { res, body: (await res.json()) as Record<string, unknown> };
}

function useWikimedia(extmetadata: Meta) {
  vi.stubGlobal("fetch", wikiFetch(extmetadata));
}

beforeEach(() => {
  resetWikiImageBackoff();
  resetDestinationImageCache();
  vi.stubEnv("GOOGLE_PLACES_API_KEY", "");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Wikimedia destination-page result with extmetadata", () => {
  it("includes plain-text author and licence alongside the unchanged fields", async () => {
    useWikimedia({
      Artist: { value: "Jane Doe" },
      LicenseShortName: { value: "CC BY-SA 4.0" },
    });
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(body.author).toBe("Jane Doe");
    expect(body.licence).toBe("CC BY-SA 4.0");
    expect(typeof body.url).toBe("string");
    expect(body.url as string).toMatch(/^https:\/\/upload\.wikimedia\.org\//);
    expect(typeof body.label).toBe("string");
    expect(typeof body.srcset).toBe("string");
  });

  it("strips HTML from Artist and decodes entities", async () => {
    useWikimedia({
      Artist: {
        value:
          '<a href="//commons.wikimedia.org/wiki/User:Jane" title="User:Jane"><b>Jane</b> &amp; Co</a><script>alert(1)</script>',
      },
      LicenseShortName: { value: "<span>CC0</span>" },
    });
    const { body } = await get();
    expect(body.author).not.toMatch(/[<>]/);
    expect(body.author).toContain("Jane & Co");
    expect(body.licence).toBe("CC0");
  });

  it("includes only the field that has a value", async () => {
    useWikimedia({ Artist: { value: "   " }, LicenseShortName: { value: "Public domain" } });
    const { body } = await get();
    expect(body.licence).toBe("Public domain");
    expect("author" in body).toBe(false);
  });
});

describe("Wikimedia result without usable extmetadata", () => {
  it.each([
    ["no extmetadata object", undefined],
    ["empty extmetadata object", {}],
    ["null values", { Artist: null, LicenseShortName: null }],
    ["empty strings", { Artist: { value: "" }, LicenseShortName: { value: "" } }],
    ["whitespace only", { Artist: { value: "  \n\t " }, LicenseShortName: { value: "   " } }],
    ["markup only", { Artist: { value: "<br/><span> </span>" }, LicenseShortName: { value: "<i></i>" } }],
    ["non-string values", { Artist: { value: 42 }, LicenseShortName: { value: { x: 1 } } }],
  ] as Array<[string, Meta]>)("omits both keys for %s", async (_name, meta) => {
    useWikimedia(meta);
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(typeof body.url).toBe("string");
    expect("author" in body).toBe(false);
    expect("licence" in body).toBe(false);
  });

  it("keeps the exact legacy key set (callers reading url, label, srcset are unaffected)", async () => {
    useWikimedia(undefined);
    const { body } = await get();
    expect(Object.keys(body).sort()).toEqual(["label", "representative", "source", "srcset", "url"]);
    expect(body.source).toBe("resolved");
  });
});

describe("backward compatibility", () => {
  it("url, label and srcset are identical with and without extmetadata", async () => {
    useWikimedia(undefined);
    const plain = (await get()).body;
    resetDestinationImageCache();
    resetWikiImageBackoff();
    useWikimedia({ Artist: { value: "Jane Doe" }, LicenseShortName: { value: "CC BY 4.0" } });
    const attributed = (await get()).body;
    const { author, licence, ...rest } = attributed;
    expect(author).toBe("Jane Doe");
    expect(licence).toBe("CC BY 4.0");
    expect(rest).toEqual(plain);
  });
});

describe("Google place-photo result", () => {
  it("never carries author or licence", async () => {
    vi.stubEnv("GOOGLE_PLACES_API_KEY", "test-key");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("places.googleapis.com")) {
        return json({
          places: [{ id: "p1", photos: [{ name: "places/abc/photos/def", authorAttributions: [{ displayName: "G User" }] }] }],
        });
      }
      return json({}, 500);
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(String(body.url)).toMatch(/^\/api\/place-photo\?ref=/);
    expect("author" in body).toBe(false);
    expect("licence" in body).toBe(false);
  });
});

describe("non-destination and candidate paths", () => {
  it("a provider candidate url has no attribution keys", async () => {
    const u = "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/X.jpg/500px-X.jpg";
    const { body } = await get(`kind=destination&query=Goa&url=${encodeURIComponent(u)}`);
    expect(body).toMatchObject({ url: u });
    expect("author" in body).toBe(false);
    expect("licence" in body).toBe(false);
  });

  it("a no-image answer has no attribution keys", async () => {
    vi.stubGlobal("fetch", (async () => json({}, 500)) as typeof fetch);
    const { body } = await get();
    expect(body.url).toBeNull();
    expect("author" in body).toBe(false);
    expect("licence" in body).toBe(false);
  });
});
