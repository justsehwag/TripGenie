import { describe, expect, it } from "vitest";
import { encodeJpegXObject, parseJpeg } from "../lib/pdf-jpeg";

function makeJpeg(opts: { sof?: number; precision?: number; comps?: number; w?: number; h?: number; eoi?: boolean } = {}) {
  const { sof = 0xc0, precision = 8, comps = 3, w = 300, h = 200, eoi = true } = opts;
  const sofPayload = [precision, h >> 8, h & 255, w >> 8, w & 255, comps];
  for (let c = 0; c < comps; c++) sofPayload.push(c + 1, 0x11, 0);
  const len = sofPayload.length + 2;
  const out = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, sof, len >> 8, len & 255, ...sofPayload, 0xff, 0xda, 0x00, 0x02, 0x12, 0x34];
  if (eoi) out.push(0xff, 0xd9);
  return new Uint8Array(out);
}

describe("parseJpeg", () => {
  it("parses baseline JPEG", () => {
    expect(parseJpeg(makeJpeg())).toEqual({ width: 300, height: 200, components: 3, bitsPerComponent: 8 });
  });
  it("parses progressive grayscale", () => {
    expect(parseJpeg(makeJpeg({ sof: 0xc2, comps: 1, w: 5, h: 7 }))).toEqual({ width: 5, height: 7, components: 1, bitsPerComponent: 8 });
  });
  it("rejects invalid input without throwing", () => {
    expect(parseJpeg(new Uint8Array())).toBeNull();
    expect(parseJpeg(new Uint8Array([1, 2, 3, 4, 5]))).toBeNull();
    expect(parseJpeg(makeJpeg({ eoi: false }))).toBeNull();
    expect(parseJpeg(makeJpeg({ precision: 12 }))).toBeNull();
    expect(parseJpeg(makeJpeg({ comps: 4 }))).toBeNull();
    expect(parseJpeg(makeJpeg({ w: 0 }))).toBeNull();
    expect(parseJpeg(makeJpeg().subarray(0, 12))).toBeNull();
  });
});

describe("encodeJpegXObject", () => {
  it("emits the dictionary and unmodified bytes", () => {
    const bytes = makeJpeg();
    const info = parseJpeg(bytes)!;
    const { dict, streamBytes } = encodeJpegXObject(bytes, info);
    expect(streamBytes).toBe(bytes);
    for (const s of ["/Subtype /Image", "/Filter /DCTDecode", "/Width 300", "/Height 200", "/ColorSpace /DeviceRGB", "/BitsPerComponent 8", `/Length ${bytes.length}`]) {
      expect(dict).toContain(s);
    }
  });
  it("uses DeviceGray for one component", () => {
    const bytes = makeJpeg({ comps: 1 });
    expect(encodeJpegXObject(bytes, parseJpeg(bytes)!).dict).toContain("/ColorSpace /DeviceGray");
  });
});
