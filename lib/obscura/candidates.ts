/**
 * Candidate URL selection. URLs come only from the Evidence_Set snippets already fetched by
 * SearXNG (Req 2.1, 2.2, 2.4). Pure, never throws. Server-side only.
 */
import type { EvidenceSet } from "@/lib/web-pricing/evidence";
import { isAllowedCandidate, normalizeUrl } from "./policy";

/** At most this many Candidate_URLs per item (Req 2.6). */
export const MAX_CANDIDATES_PER_ITEM = 2;

const OFFICIAL_SUFFIXES = [".gov", ".gov.in", ".nic.in", ".org"] as const;

export interface PickCandidateOptions {
  /** Host of the item's own website, when known. Ranked first. Unused by callers today. */
  officialHost?: string;
  /** Extra denylist entries (OBSCURA_DOMAIN_DENYLIST_EXTRA). */
  denylistExtra?: readonly string[];
  /** Upper bound, never above MAX_CANDIDATES_PER_ITEM. */
  max?: number;
}

function bareHost(h: string): string {
  return String(h ?? "").trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
}

export function isOfficialLookingHost(host: string): boolean {
  const h = bareHost(host);
  return OFFICIAL_SUFFIXES.some((s) => h.endsWith(s));
}

function matchesOfficialHost(host: string, officialHost: string | undefined): boolean {
  const o = bareHost(officialHost ?? "");
  if (!o) return false;
  const h = bareHost(host);
  return h === o || h.endsWith("." + o);
}

/**
 * Returns at most 2 distinct https URLs from the set's snippets that pass the access policy,
 * ordered: officialHost match, then official-looking TLD, then the rest (original order within a rank).
 */
export function pickCandidateUrls(
  set: EvidenceSet | undefined,
  opts: PickCandidateOptions = {},
): string[] {
  try {
    if (!set || !Array.isArray(set.snippets)) return [];
    const max = Math.max(0, Math.min(MAX_CANDIDATES_PER_ITEM, Math.floor(opts.max ?? MAX_CANDIDATES_PER_ITEM)));
    if (max === 0) return [];
    const seen = new Set<string>();
    const ranked: Array<{ url: string; rank: number; order: number }> = [];
    let order = 0;
    for (const s of set.snippets) {
      const allowed = isAllowedCandidate(s?.url, opts.denylistExtra ?? []);
      if (!allowed) continue;
      const norm = normalizeUrl(allowed);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      let host = "";
      try {
        host = new URL(allowed).hostname;
      } catch {
        continue;
      }
      const rank = matchesOfficialHost(host, opts.officialHost) ? 0 : isOfficialLookingHost(host) ? 1 : 2;
      ranked.push({ url: allowed, rank, order: order++ });
    }
    ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);
    return ranked.slice(0, max).map((r) => r.url);
  } catch {
    return [];
  }
}
