import { describe, expect, it } from "vitest";
import { createDestinationImageCache, resolveDestinationImage } from "@/lib/destination-image";
import { plainExtmetadata, resetWikiImageBackoff, resolveWikiImage } from "@/lib/wiki-image";

/** Task 9.1: Wikimedia author and licence from imageinfo extmetadata. Injected fetch only. */

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const IMAGES = {
  query: { pages: [{ ns: 0, title: "Flagland", images: [{ title: "File:Flagland Cliffs at dawn.jpg" }] }] },
};

function info(extmetadata?: unknown) {
  return {
    query: {
      pages: [
        {
          ns: 6,
          title: "File:Flagland Cliffs at dawn.jpg",
          imageinfo: [
            {
              url: "https://upload.wikimedia.org/wikipedia/commons/d/d4/Flagland_Cliffs_at_dawn.jpg",
              width: 4000,
              height: 2500,
              mime: "image/jpeg",
              ...(extmetadata ? { extmetadata } : {}),
            },
          ],
        },
      ],
    },
  };
}

function makeFetch(imageinfo: unknown, urls: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    const prop = new URL(url).searchParams.get("prop");
    if (prop === "pageimages") return json({ query: { pages: [{ ns: 0, title: "x", missing: true }] } });
    if (prop === "images") return json(IMAGES);
    if (prop === "imageinfo") return json(imageinfo);
    return json({});
  }) as typeof fetch;
}

const deps = (fetchImpl: typeof fetch) => ({
  fetchImpl,
  now: () => 1_000_000,
  contact: "t@example.com",
  placesKey: () => "",
  cache: createDestinationImageCache(),
});

describe("plainExtmetadata", () => {
  it("strips tags, decodes entities, collapses whitespace", () => {
    expect(plainExtmetadata('<a href="//x"><span>Jane  &amp; Joe</span></a>\n&lt;b&gt; &#169;')).toBe("Jane & Joe b ©");
  });
  it("caps length at 200 and returns undefined for empty or non-strings", () => {
    expect(plainExtmetadata("a".repeat(500))!.length).toBe(200);
    expect(plainExtmetadata("<br>  ")).toBeUndefined();
    expect(plainExtmetadata(undefined)).toBeUndefined();
    expect(plainExtmetadata(42)).toBeUndefined();
  });
  it("never leaves markup after decoding", () => {
    expect(plainExtmetadata("&lt;script&gt;x&lt;/script&gt;")).not.toMatch(/[<>]/);
  });
});

describe("destination image author and licence", () => {
  it("requests extmetadata in the same imageinfo call and returns plain-text fields", async () => {
    resetWikiImageBackoff();
    const urls: string[] = [];
    const f = makeFetch(
      info({
        Artist: { value: '<a href="//commons.wikimedia.org/wiki/User:Ann">Ann <b>Lee</b></a>' },
        LicenseShortName: { value: "CC BY-SA 4.0" },
      }),
      urls,
    );
    const r = await resolveDestinationImage("Flagland", "card", 0, deps(f));
    expect(r).toMatchObject({ source: "destination-page", author: "Ann Lee", licence: "CC BY-SA 4.0" });
    const infoUrls = urls.filter((u) => u.includes("prop=imageinfo"));
    expect(infoUrls).toHaveLength(1);
    expect(infoUrls[0]).toContain("extmetadata");
    expect(infoUrls[0]).toContain("iiextmetadatafilter=Artist%7CLicenseShortName");
  });

  it("leaves both fields absent when extmetadata is missing, and carries them through the cache", async () => {
    resetWikiImageBackoff();
    const bare = await resolveDestinationImage("Flagland", "card", 0, deps(makeFetch(info())));
    expect(bare).toHaveProperty("source", "destination-page");
    expect(bare).not.toHaveProperty("author");
    expect(bare).not.toHaveProperty("licence");

    resetWikiImageBackoff();
    const d = deps(makeFetch(info({ Artist: { value: "Bo" }, LicenseShortName: { value: "CC0" } })));
    await resolveDestinationImage("Flagland", "card", 0, d);
    const cached = await resolveDestinationImage("Flagland", "card", 0, {
      ...d,
      fetchImpl: (() => {
        throw new Error("no request expected");
      }) as unknown as typeof fetch,
    });
    expect(cached).toMatchObject({ author: "Bo", licence: "CC0" });
  });

  it("is forwarded by resolveWikiImage for kind=destination", async () => {
    resetWikiImageBackoff();
    const f = makeFetch(info({ Artist: { value: "Cy" }, LicenseShortName: { value: "Public domain" } }));
    const r = await resolveWikiImage("Flagland", { kind: "destination", fetchImpl: f, now: () => 1_000_000, contact: "t@example.com" });
    expect(r).toMatchObject({ author: "Cy", licence: "Public domain" });
  });
});
