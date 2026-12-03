/**
 * Minimal structural parser for PDFs produced by lib/pdf.ts (classic xref, no
 * object streams). Works on latin1 text so byte offsets equal string indices.
 */

export interface PdfObject {
  id: number;
  /** Byte offset of the "N 0 obj" token. */
  offset: number;
  /** Text between "obj\n" and "\nendobj" (includes any stream). */
  body: string;
  /** Dictionary text (body before "stream", if any). */
  dict: string;
  /** Raw stream data, when the object has a stream. */
  stream?: string;
}

export interface XrefEntry {
  id: number;
  offset: number;
  gen: number;
  inUse: boolean;
}

export interface PdfPage {
  id: number;
  resources: string;
  /** XObject resource names (without the leading slash), e.g. "Im1". */
  xobjectNames: string[];
  contentIds: number[];
  /** Names painted by `/Name Do` in the page's content streams. */
  doNames: string[];
}

export interface PdfStructure {
  text: string;
  header: string;
  hasEof: boolean;
  objects: Map<number, PdfObject>;
  xref: XrefEntry[];
  xrefOffset: number;
  trailerSize: number;
  startxref: number;
  /** All `N 0 R` references found outside stream data, with the object they live in. */
  refs: Array<{ from: number | "trailer"; to: number }>;
  pages: PdfPage[];
  /** Object numbers defined more than once in the file body. */
  duplicateIds: number[];
}

export const toLatin1 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1");

export function parsePdf(bytes: Uint8Array): PdfStructure {
  const text = toLatin1(bytes);
  const header = text.slice(0, text.indexOf("\n"));
  const hasEof = text.endsWith("%%EOF");

  const sx = text.lastIndexOf("startxref");
  const startxref = sx >= 0 ? Number(/startxref\s+(\d+)/.exec(text.slice(sx))?.[1]) : NaN;

  const xrefOffset = text.lastIndexOf("\nxref\n") + 1;
  const trailerIdx = text.indexOf("trailer", xrefOffset);
  const trailerText = text.slice(trailerIdx, sx);
  const trailerSize = Number(/\/Size\s+(\d+)/.exec(trailerText)?.[1]);

  const xref: XrefEntry[] = [];
  const xrefBody = text.slice(xrefOffset, trailerIdx).split("\n");
  // xrefBody: "xref", "0 N", entries...
  for (let i = 2, id = 0; i < xrefBody.length; i++) {
    const m = /^(\d{10}) (\d{5}) ([nf]) ?$/.exec(xrefBody[i]);
    if (!m) continue;
    xref.push({ id: id++, offset: Number(m[1]), gen: Number(m[2]), inUse: m[3] === "n" });
  }

  // Objects: walk by sequential "N 0 obj\n" ... "\nendobj\n" using stream-aware scanning.
  const objects = new Map<number, PdfObject>();
  const duplicateIds: number[] = [];
  const objEnd = xrefOffset;
  let pos = text.indexOf("%PDF");
  pos = text.indexOf("\n", pos) + 1;
  while (pos < objEnd) {
    const m = /^(\d+) 0 obj\n/.exec(text.slice(pos, pos + 32));
    if (!m) break;
    const id = Number(m[1]);
    const bodyStart = pos + m[0].length;
    const streamAt = text.indexOf("stream\n", bodyStart);
    const endobjAt = text.indexOf("\nendobj\n", bodyStart);
    let end = endobjAt;
    let dict = "";
    let stream: string | undefined;
    const nextObjHint = endobjAt < 0 ? objEnd : endobjAt;
    if (streamAt >= 0 && streamAt < nextObjHint) {
      dict = text.slice(bodyStart, streamAt).trimEnd();
      const len = Number(/\/Length\s+(\d+)/.exec(dict)?.[1]);
      const dataStart = streamAt + "stream\n".length;
      stream = text.slice(dataStart, dataStart + len);
      end = text.indexOf("\nendobj\n", dataStart + len);
    } else {
      dict = text.slice(bodyStart, endobjAt);
    }
    if (end < 0) break;
    if (objects.has(id)) duplicateIds.push(id);
    objects.set(id, { id, offset: pos, body: text.slice(bodyStart, end), dict, stream });
    pos = end + "\nendobj\n".length;
  }

  const refs: PdfStructure["refs"] = [];
  const scan = (src: string, from: number | "trailer") => {
    for (const m of src.matchAll(/(\d+) 0 R\b/g)) refs.push({ from, to: Number(m[1]) });
  };
  for (const o of objects.values()) scan(o.dict, o.id);
  scan(trailerText, "trailer");

  const pages: PdfPage[] = [];
  for (const o of objects.values()) {
    if (!/\/Type\s*\/Page\b(?!s)/.test(o.dict)) continue;
    const resources = /\/Resources\s*(<<[\s\S]*>>)\s*(?:\/Contents|\/Parent|\/MediaBox|>>)/.exec(o.dict)?.[1] ?? o.dict;
    const xo = /\/XObject\s*<<([^>]*)>>/.exec(resources)?.[1] ?? "";
    const xobjectNames = [...xo.matchAll(/\/([A-Za-z0-9_.-]+)\s+\d+ 0 R/g)].map((m) => m[1]);
    const contentIds: number[] = [];
    const cm = /\/Contents\s*(\[[^\]]*\]|\d+ 0 R)/.exec(o.dict)?.[1] ?? "";
    for (const m of cm.matchAll(/(\d+) 0 R/g)) contentIds.push(Number(m[1]));
    const doNames: string[] = [];
    for (const cid of contentIds) {
      const s = objects.get(cid)?.stream ?? "";
      for (const m of s.matchAll(/\/([A-Za-z0-9_.-]+)\s+Do\b/g)) doNames.push(m[1]);
    }
    pages.push({ id: o.id, resources, xobjectNames, contentIds, doNames });
  }
  pages.sort((a, b) => a.id - b.id);

  return { text, header, hasEof, objects, xref, xrefOffset, trailerSize, startxref, refs, pages, duplicateIds };
}

/** Returns a list of structural problems; empty means the PDF is valid. */
export function validatePdf(bytes: Uint8Array): string[] {
  const p = parsePdf(bytes);
  const errs: string[] = [];
  if (!/^%PDF-1\.\d$/.test(p.header)) errs.push("bad header: " + p.header);
  if (!p.hasEof) errs.push("missing %%EOF at end");
  if (p.startxref !== p.xrefOffset) errs.push(`startxref ${p.startxref} != xref offset ${p.xrefOffset}`);
  if (p.trailerSize !== p.xref.length) errs.push(`/Size ${p.trailerSize} != xref entries ${p.xref.length}`);
  if (p.xref[0]?.inUse !== false) errs.push("xref entry 0 must be free");
  for (const e of p.xref) {
    if (!e.inUse) continue;
    const o = p.objects.get(e.id);
    if (!o) errs.push(`xref entry ${e.id} has no object`);
    else if (o.offset !== e.offset) errs.push(`object ${e.id} offset ${o.offset} != xref ${e.offset}`);
    else if (!new RegExp("^" + e.id + " 0 obj\\n").test(p.text.slice(e.offset, e.offset + 24))) errs.push(`object ${e.id} header not at offset ${e.offset}`);
  }
  if (p.objects.size !== p.xref.length - 1) errs.push(`parsed ${p.objects.size} objects, xref has ${p.xref.length - 1}`);
  for (const r of p.refs) if (!p.objects.has(r.to)) errs.push(`unresolved ${r.to} 0 R from ${r.from}`);
  for (const o of p.objects.values()) {
    if (o.stream === undefined) continue;
    const len = Number(/\/Length\s+(\d+)/.exec(o.dict)?.[1]);
    if (o.stream.length !== len) errs.push(`object ${o.id} /Length ${len} != stream ${o.stream.length}`);
  }
  for (const id of p.duplicateIds) errs.push(`object ${id} defined more than once`);
  for (const m of p.text.matchAll(/\/Kids\s*\[([^\]]*)\]/g)) {
    for (const k of m[1].matchAll(/(\d+) 0 R/g)) {
      const o = p.objects.get(Number(k[1]));
      if (!o || !/\/Type\s*\/Page\b(?!s)/.test(o.dict)) errs.push(`/Kids entry ${k[1]} is not a /Page object`);
    }
  }
  for (const pg of p.pages) {
    for (const n of pg.doNames) if (!pg.xobjectNames.includes(n)) errs.push(`page ${pg.id} paints /${n} without XObject resource`);
  }
  return errs;
}
