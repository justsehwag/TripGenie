import { describe, expect, it } from "vitest";
import { buildPlacePhotoUrl, classifyProvenance, isPermittedRequest } from "@/lib/pdf-images/sources";

const REF = "places/ChIJabc/photos/AUy1_x";
const WIKI = "https://upload.wikimedia.org/wikipedia/commons/a/a9/Example.jpg";

describe("buildPlacePhotoUrl", () => {
  it("matches the app's string byte for byte", () => {
    expect(buildPlacePhotoUrl(REF, 640)).toBe("/api/place-photo?ref=" + encodeURIComponent(REF) + "&w=640");
    expect(buildPlacePhotoUrl(REF, 640)).toBe("/api/place-photo?ref=places%2FChIJabc%2Fphotos%2FAUy1_x&w=640");
  });
});

describe("classifyProvenance", () => {
  it("classifies same-origin place-photo as google-places", () => {
    expect(classifyProvenance(buildPlacePhotoUrl(REF, 1600))).toBe("google-places");
    expect(classifyProvenance("https://app.test" + buildPlacePhotoUrl(REF, 1600), "https://app.test")).toBe("google-places");
  });
  it("classifies Wikimedia hosts as wikimedia", () => {
    expect(classifyProvenance(WIKI)).toBe("wikimedia");
    expect(classifyProvenance("https://commons.wikimedia.org/x.jpg")).toBe("wikimedia");
  });
  it("returns null for other hosts, even allowlisted ones", () => {
    expect(classifyProvenance("https://picsum.photos/200")).toBeNull();
    expect(classifyProvenance("https://evil.example/a.jpg")).toBeNull();
    expect(classifyProvenance("//evil.example/api/place-photo")).toBeNull();
    expect(classifyProvenance("/api/image?q=x")).toBeNull();
    expect(classifyProvenance("")).toBeNull();
  });
});

describe("isPermittedRequest", () => {
  it("permits same-origin endpoints", () => {
    expect(isPermittedRequest("/api/image?q=x")).toBe(true);
    expect(isPermittedRequest(buildPlacePhotoUrl(REF, 640))).toBe(true);
    expect(isPermittedRequest("/api/place-photo/attribution?ref=x")).toBe(true);
    expect(isPermittedRequest("https://app.test/api/image?q=x", "https://app.test")).toBe(true);
  });
  it("rejects other same-origin paths and foreign origins", () => {
    expect(isPermittedRequest("/api/trips")).toBe(false);
    expect(isPermittedRequest("https://other.test/api/image", "https://app.test")).toBe(false);
    expect(isPermittedRequest("https://app.test/api/image")).toBe(false);
    expect(isPermittedRequest("//evil.example/api/image")).toBe(false);
  });
  it("permits Wikimedia GET only", () => {
    expect(isPermittedRequest(WIKI)).toBe(true);
    expect(isPermittedRequest(WIKI, undefined, "POST")).toBe(false);
    expect(isPermittedRequest("http://upload.wikimedia.org/a.jpg")).toBe(false);
    expect(isPermittedRequest("https://picsum.photos/200")).toBe(false);
  });
});
