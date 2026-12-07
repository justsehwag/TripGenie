/**
 * Corrects a mistyped destination name ("duabi" -> "Dubai") for the itinerary
 * and the trip title. Pure, total, client-safe: no I/O, never throws.
 *
 * Only a clear single-edit typo (two edits for names of 9+ letters) of one known
 * city or country is corrected. An exact match, a prefix, a tie between two
 * different names, or a name that is not close to any known place is returned as
 * typed, so a real town that is not in the list is never rewritten to another.
 */
import { airportCandidates } from "./destination-airports";
import { fuzzyMatch, normalizePlace, type FuzzyCandidate } from "./fuzzy-match";
import { WORLD_PLACES } from "./world-places";

let cached: FuzzyCandidate[] | null = null;

function candidates(): FuzzyCandidate[] {
  if (cached) return cached;
  const base = airportCandidates();
  const seen = new Set<string>();
  for (const c of base) for (const f of [c.label, ...(c.aliases ?? [])]) seen.add(normalizePlace(f));
  const extra: FuzzyCandidate[] = [];
  for (const p of WORLD_PLACES) {
    for (const label of [p.name, p.country]) {
      const key = normalizePlace(label);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      extra.push({ id: `world:${label}`, label });
    }
  }
  cached = [...base, ...extra];
  return cached;
}

/** The corrected name, or `typed` (trimmed) when there is nothing safe to correct. */
export function correctDestinationName(typed: string | null | undefined): string {
  const raw = typeof typed === "string" ? typed.trim() : "";
  try {
    const key = normalizePlace(raw);
    if (key.length < 5 || /\d/.test(key)) return raw;
    const all = candidates();
    for (const c of all) {
      for (const f of [c.label, ...(c.aliases ?? [])]) if (normalizePlace(f) === key) return raw;
    }
    const cap = key.length >= 9 ? 2 : 1;
    const hits = fuzzyMatch(raw, all, 8).filter((h) => !h.prefix && h.distance > 0 && h.distance <= cap);
    if (hits.length === 0) return raw;
    const best = hits[0].distance;
    const labels = new Set(hits.filter((h) => h.distance === best).map((h) => normalizePlace(h.label)));
    if (labels.size !== 1) return raw;
    return hits[0].label;
  } catch {
    return raw;
  }
}
