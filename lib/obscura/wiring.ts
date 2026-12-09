// SERVER-ONLY. Do not import from a "use client" module.
//
// Connects the Obscura extraction service to the places-first batch. Both helpers return {}
// when the flag is off or the configuration is invalid, so the flag-off path is unchanged.
// The service is created once per process (lazily), so its cache and per-host gate persist
// across requests within one Lambda instance.
import { obscuraRuntimeConfig } from "@/lib/config";
import type { PlaceCandidate } from "@/lib/providers/google-places";
import { createExtractionService, type ExtractionService } from "./service";

let singleton: ExtractionService | null = null;

/** `{ obscura }` when the feature is on and fully configured, otherwise `{}`. */
export function obscuraEnrichDeps(): { obscura?: ExtractionService } {
  try {
    if (obscuraRuntimeConfig() === null) return {};
    if (singleton === null) singleton = createExtractionService();
    return { obscura: singleton };
  } catch {
    return {};
  }
}

/** `{ hoursUnlisted }` when the feature is on and fully configured, otherwise `{}`. */
export function obscuraInputFields(candidate: Pick<PlaceCandidate, "hours">): { hoursUnlisted?: boolean } {
  try {
    if (obscuraRuntimeConfig() === null) return {};
    return { hoursUnlisted: candidate.hours == null };
  } catch {
    return {};
  }
}
