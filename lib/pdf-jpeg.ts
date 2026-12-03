/**
 * Pure JPEG sniffer and PDF image XObject encoder. No DOM, network or Node imports.
 */

export interface JpegInfo {
  width: number;
  height: number;
  components: 1 | 3;
  bitsPerComponent: 8;
}

/**
 * Validates a JPEG (FF D8 FF start, 8-bit SOF0/SOF1/SOF2 with 1 or 3 components,
 * trailing FF D9) and returns its dimensions. Returns null on any problem; never throws.
 */
export function parseJpeg(bytes: Uint8Array): JpegInfo | null {
  try {
    const n = bytes?.length ?? 0;
    if (n < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
    if (bytes[n - 2] !== 0xff || bytes[n - 1] !== 0xd9) return null;

    let i = 2;
    while (i < n) {
      if (bytes[i] !== 0xff) return null;
      while (i < n && bytes[i] === 0xff) i++; // skip fill bytes
      if (i >= n) return null;
      const marker = bytes[i++];
      if (marker === 0x00) return null;
      // Standalone markers carry no length.
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      // EOI or start of scan reached before any frame header.
      if (marker === 0xd9 || marker === 0xda) return null;
      if (i + 2 > n) return null;
      const len = (bytes[i] << 8) | bytes[i + 1];
      if (len < 2 || i + len > n) return null;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (len < 8) return null;
        const precision = bytes[i + 2];
        const height = (bytes[i + 3] << 8) | bytes[i + 4];
        const width = (bytes[i + 5] << 8) | bytes[i + 6];
        const components = bytes[i + 7];
        if (precision !== 8) return null;
        if (components !== 1 && components !== 3) return null;
        if (width < 1 || height < 1) return null;
        return { width, height, components, bitsPerComponent: 8 };
      }
      i += len;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Builds the image XObject dictionary text (including the surrounding << >>) and the
 * unmodified JPEG bytes to use as the stream body. /Length equals streamBytes.length.
 */
export function encodeJpegXObject(
  bytes: Uint8Array,
  info: JpegInfo,
): { dict: string; streamBytes: Uint8Array } {
  const cs = info.components === 1 ? "/DeviceGray" : "/DeviceRGB";
  const dict =
    `<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Width ${info.width} ` +
    `/Height ${info.height} /ColorSpace ${cs} /BitsPerComponent 8 /Length ${bytes.length} >>`;
  return { dict, streamBytes: bytes };
}
