/**
 * Display currency choice state (pure helpers).
 *
 * The choice is display-only; INR stays the canonical currency. Storage is
 * passed in so the helpers stay pure and testable. A null or throwing storage
 * (private mode, SSR, blocked cookies) is tolerated: reads return null and
 * writes do nothing.
 */

export type DisplayChoice = "local" | "inr";

export const DISPLAY_CHOICE_KEY = "tripgenie.displayCurrency";

function isChoice(value: unknown): value is DisplayChoice {
  return value === "local" || value === "inr";
}

/** Returns the stored choice, or null when missing, invalid or unreadable. */
export function readChoice(
  storage: Pick<Storage, "getItem"> | null | undefined,
): DisplayChoice | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(DISPLAY_CHOICE_KEY);
    return isChoice(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** Stores the choice; silently ignores a null or throwing storage. */
export function writeChoice(
  storage: Pick<Storage, "setItem"> | null | undefined,
  choice: DisplayChoice,
): void {
  if (!storage) return;
  try {
    storage.setItem(DISPLAY_CHOICE_KEY, choice);
  } catch {
    /* storage unavailable: the choice lives in component state only */
  }
}

export function toggleChoice(choice: DisplayChoice): DisplayChoice {
  return choice === "local" ? "inr" : "local";
}

/**
 * INR when no live rate is available; otherwise the stored valid choice,
 * defaulting to "local".
 */
export function effectiveChoice(
  stored: DisplayChoice | null | undefined,
  fxAvailable: boolean,
): DisplayChoice {
  if (!fxAvailable) return "inr";
  return isChoice(stored) ? stored : "local";
}
