// Chat intake state machine (pure, client-safe; no network, no storage, no AWS SDK).
// The chat owns control flow here: fixed question order, no defaults, explicit skip,
// and navigation only on the "generate" event. See the chat-images-bedrock-planner
// design, "Part A: Chat intake".
import type { TripContext } from "./types";
import { REQUIRED_FIELDS, MAX_QUESTIONS, type RequiredField } from "./preference-controller";
import { fallbackPhrase } from "./intake-fallback";
import { resolvePace } from "./itinerary/pace";
import { resolveBudgetLevel } from "./cost-caps";
import { budgetLevelFor } from "./budget-amount";

export type FieldStatus = "unset" | "answered" | "skipped" | "carried";
/** Unconfirmed values from vague wording ("short trip", "with friends"). Never part of `context`. */
export interface SuggestedFields {
  durationDays?: number;
  travellers?: { adults: number; children: number };
}
export type IntakePhase = "recap" | "collecting" | "summary";

export interface ChatIntakeState {
  /** Values only; never defaults. */
  context: TripContext;
  status: Record<RequiredField, FieldStatus>;
  /** The field of the open question. */
  asked: RequiredField | null;
  /** Questions asked so far. Re-asks are not counted. */
  questionsAsked: number;
  phase: IntakePhase;
  /** Pending suggestions awaiting a yes. The field stays "unset" until confirmed or overridden. */
  suggested?: SuggestedFields;
}

export type ChatEvent =
  | { type: "seed"; context: TripContext }
  /** `extracted` is already grounded by the caller. */
  | { type: "text"; text: string; extracted: Partial<TripContext>; routeOnly?: boolean; suggested?: SuggestedFields }
  | { type: "skip" }
  | { type: "keep-carried" }
  | { type: "edit"; field: RequiredField; value: TripContext[RequiredField] | undefined }
  | { type: "generate" }
  | { type: "reset" };

export interface ChatStep {
  state: ChatIntakeState;
  /** Assistant message to append (question, recap or summary lead-in). */
  message: string;
  /** True only for `generate` with origin and destination set. */
  navigate: boolean;
}

export interface SummaryRow {
  field: RequiredField;
  label: string;
  /** The value, "Skipped" or "Not answered". */
  display: string;
  status: FieldStatus | "not-answered";
  carried: boolean;
  /** For example "Pace defaults to balanced". Text only. */
  defaultNote?: string;
}

export const SKIPPABLE: readonly RequiredField[] = REQUIRED_FIELDS.filter(
  (f) => f !== "origin" && f !== "destination",
);

export const SKIP_REFUSAL_TEXT = "I need this one to plan your trip.";
export const SUMMARY_TEXT =
  "Here is your trip summary. Edit anything, then choose Generate itinerary.";
export const REASK_PREFIX = "I did not catch a trip detail there.";

const YES_REPLY = /^\s*(?:yes(?: please)?|yeah|yep|yup|sure(?: thing)?|ok(?:ay)?|sounds good|that works|go ahead|confirm)\s*[.!]*\s*$/i;
const CONFIRM_CHIP = /^\s*confirm\s+\d+\s+(?:days?|adults?)\s*$/i;

function isYesReply(text: unknown): boolean {
  return typeof text === "string" && (YES_REPLY.test(text) || CONFIRM_CHIP.test(text));
}

function suggestionFor(state: ChatIntakeState, field: RequiredField): unknown {
  if (field === "durationDays") return state.suggested?.durationDays;
  if (field === "travellers") return state.suggested?.travellers;
  return undefined;
}

function confirmPhrase(state: ChatIntakeState, field: RequiredField): string | undefined {
  const s = suggestionFor(state, field);
  if (field === "durationDays" && typeof s === "number" && s > 0) {
    const lead = s === 3 ? "A weekend trip" : s === 4 ? "A short trip" : "A trip";
    return `${lead} - shall we plan ${s} day${s === 1 ? "" : "s"}? Say yes or tell me the number of days.`;
  }
  if (field === "travellers" && s && typeof s === "object") {
    const t = s as { adults: number; children: number };
    return `Travelling with friends - shall I plan for ${formatValue("travellers", t)}? Say yes or tell me how many.`;
  }
  return undefined;
}

function questionFor(state: ChatIntakeState, field: RequiredField): string {
  return confirmPhrase(state, field) ?? fallbackPhrase(field);
}

const LABELS: Record<RequiredField, string> = {
  origin: "From",
  destination: "To",
  durationDays: "Days",
  travellers: "Travellers",
  budgetLevel: "Budget",
  diet: "Diet",
  pace: "Pace",
  interests: "Interests",
};

function hasValue(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === "string") return v.trim().length > 0;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.length > 0;
  return typeof v === "object";
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function isCount(v: unknown): boolean {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** Type check for an edited value. origin and destination must be non-empty strings. */
function isValidFieldValue(field: RequiredField, v: unknown): boolean {
  switch (field) {
    case "origin":
    case "destination":
    case "budgetLevel":
    case "diet":
    case "pace":
      return isNonEmptyString(v);
    case "durationDays":
      return typeof v === "number" && Number.isFinite(v) && v > 0;
    case "travellers": {
      if (!v || typeof v !== "object" || Array.isArray(v)) return false;
      const t = v as { adults?: unknown; children?: unknown };
      return isCount(t.adults) && isCount(t.children);
    }
    case "interests":
      return Array.isArray(v) && v.length > 0 && v.every(isNonEmptyString);
  }
}

function isCountValue(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function isBudgetAmount(v: unknown): v is NonNullable<TripContext["budget"]> {
  if (!v || typeof v !== "object") return false;
  const b = v as { amountInr?: unknown; basis?: unknown };
  return (
    typeof b.amountInr === "number" && Number.isFinite(b.amountInr) && b.amountInr > 0 &&
    (b.basis === "total" || b.basis === "perPerson")
  );
}

/**
 * With a money budget and no level yet, derive the level once travellers and days are known.
 * Until then budgetLevel stays unset while the budget field counts as answered.
 */
function resolveBudgetLevelFromAmount(context: TripContext): void {
  if (!context.budget || context.budgetLevel !== undefined) return;
  const level = budgetLevelFor({
    budget: context.budget,
    travellers: context.travellers,
    durationDays: context.durationDays,
  });
  if (level) context.budgetLevel = level;
}

function blankStatus(): Record<RequiredField, FieldStatus> {
  const s = {} as Record<RequiredField, FieldStatus>;
  for (const f of REQUIRED_FIELDS) s[f] = "unset";
  return s;
}

export function initialIntakeState(): ChatIntakeState {
  return {
    context: {},
    status: blankStatus(),
    asked: REQUIRED_FIELDS[0],
    questionsAsked: 1,
    phase: "collecting",
  };
}

/** First field in REQUIRED_FIELDS order whose status is "unset". */
export function nextUnset(state: ChatIntakeState): RequiredField | undefined {
  return REQUIRED_FIELDS.find((f) => state.status[f] === "unset");
}

function formatValue(field: RequiredField, v: unknown): string {
  if (field === "travellers" && v && typeof v === "object") {
    const t = v as { adults?: number; children?: number };
    const a = t.adults ?? 0;
    const c = t.children ?? 0;
    return c > 0 ? `${a} adult${a === 1 ? "" : "s"}, ${c} child${c === 1 ? "" : "ren"}` : `${a} adult${a === 1 ? "" : "s"}`;
  }
  if (Array.isArray(v)) return v.join(", ");
  return String(v);
}

function defaultNoteFor(field: RequiredField): string | undefined {
  if (field === "pace") return `Pace defaults to ${resolvePace(undefined)}`;
  if (field === "budgetLevel") return `Budget defaults to ${resolveBudgetLevel(undefined)}`;
  return undefined;
}

/** Summary rows in fixed order. Skipped and unset rows carry no value. */
export function summaryRows(state: ChatIntakeState): SummaryRow[] {
  return REQUIRED_FIELDS.map((field) => {
    const st = state.status[field];
    const value = state.context[field];
    if (field === "budgetLevel" && st === "answered" && state.context.budget) {
      const b = state.context.budget;
      const amount = `INR ${b.amountInr.toLocaleString("en-IN")} ${b.basis === "perPerson" ? "per person" : "total"}`;
      return {
        field, label: LABELS[field], display: hasValue(value) ? `${amount} (${String(value)})` : amount,
        status: st, carried: false,
      };
    }
    if ((st === "answered" || st === "carried") && hasValue(value)) {
      return { field, label: LABELS[field], display: formatValue(field, value), status: st, carried: st === "carried" };
    }
    const skipped = st === "skipped";
    return {
      field,
      label: LABELS[field],
      display: skipped ? "Skipped" : "Not answered",
      status: skipped ? ("skipped" as const) : ("not-answered" as const),
      carried: false,
      defaultNote: defaultNoteFor(field),
    };
  });
}

function recapMessage(state: ChatIntakeState): string {
  const parts = REQUIRED_FIELDS.filter((f) => state.status[f] === "carried").map(
    (f) => `${LABELS[f]}: ${formatValue(f, state.context[f])}`,
  );
  return `Already provided from your earlier trip: ${parts.join("; ")}.`;
}

interface FinishOpts {
  prevAsked: RequiredField | null;
  prefix?: string;
}

/** Choose the next question or the summary. Returns the new state and message. */
function finish(base: ChatIntakeState, o: FinishOpts): { state: ChatIntakeState; message: string } {
  const next = nextUnset(base);
  const lead = o.prefix ? `${o.prefix} ` : "";
  if (!next) {
    return { state: { ...base, asked: null, phase: "summary" }, message: lead + SUMMARY_TEXT };
  }
  const keepRecap = base.phase === "recap";
  const phase: IntakePhase = keepRecap ? "recap" : "collecting";
  if (next === o.prevAsked) {
    return { state: { ...base, asked: next, phase }, message: lead + questionFor(base, next) };
  }
  if (base.questionsAsked >= MAX_QUESTIONS) {
    return { state: { ...base, asked: null, phase: "summary" }, message: lead + SUMMARY_TEXT };
  }
  return {
    state: { ...base, asked: next, phase, questionsAsked: base.questionsAsked + 1 },
    message: lead + questionFor(base, next),
  };
}

function confirmCarried(state: ChatIntakeState): ChatIntakeState {
  const status = { ...state.status };
  for (const f of REQUIRED_FIELDS) if (status[f] === "carried") status[f] = "answered";
  return { ...state, status };
}

function seed(context: TripContext): ChatStep {
  const status = blankStatus();
  const clean: TripContext = {};
  for (const f of REQUIRED_FIELDS) {
    const v = context?.[f];
    if (hasValue(v)) {
      (clean as Record<string, unknown>)[f] = v;
      status[f] = "carried";
    }
  }
  const anyCarried = REQUIRED_FIELDS.some((f) => status[f] === "carried");
  const base: ChatIntakeState = {
    context: clean,
    status,
    asked: null,
    questionsAsked: 0,
    phase: anyCarried ? "recap" : "collecting",
  };
  const fin = finish(base, { prevAsked: null });
  const message = anyCarried ? `${recapMessage(base)} ${fin.message}` : fin.message;
  // A fully carried context shows the recap, not the summary, until the traveller continues.
  if (anyCarried && !nextUnset(base)) {
    return { state: { ...base, asked: null, phase: "recap" }, message, navigate: false };
  }
  return { state: fin.state, message, navigate: false };
}

export function step(state: ChatIntakeState, event: ChatEvent): ChatStep {
  switch (event.type) {
    case "reset": {
      const s = initialIntakeState();
      return { state: s, message: fallbackPhrase(REQUIRED_FIELDS[0]), navigate: false };
    }
    case "seed":
      return seed(event.context);

    case "keep-carried": {
      const base = confirmCarried(state);
      const r = finish({ ...base, phase: "collecting" }, { prevAsked: state.asked });
      return { ...r, navigate: false };
    }

    case "text": {
      const base0 = confirmCarried(state);
      const extracted = (event.extracted ?? {}) as Record<string, unknown>;
      const context: TripContext = { ...base0.context };
      const status = { ...base0.status };
      let appliedAsked = false;
      let appliedAny = false;
      // A yes reply or the confirm chip answers the open field with its pending suggestion,
      // unless the turn carries an explicit value for that field.
      const asked = state.asked;
      if (
        asked &&
        state.status[asked] === "unset" &&
        isYesReply(event.text) &&
        !hasValue(extracted[asked])
      ) {
        const s = suggestionFor(state, asked);
        if (hasValue(s)) {
          (context as Record<string, unknown>)[asked] = s;
          status[asked] = "answered";
          appliedAsked = true;
          appliedAny = true;
        }
      }
      // A route-only turn updates the route even when it was already answered (design item 9).
      const routeTurn =
        event.routeOnly === true ||
        // Without the flag, both route fields must already be answered. Otherwise an existing
        // test (chat-intake.test.ts "does not overwrite an answered field...") would break.
        (isNonEmptyString(extracted.origin) &&
          isNonEmptyString(extracted.destination) &&
          state.status.origin !== "unset" &&
          state.status.destination !== "unset");
      for (const f of REQUIRED_FIELDS) {
        const v = extracted[f];
        if (!hasValue(v)) continue;
        const isAsked = f === state.asked;
        const isRouteField = f === "origin" || f === "destination";
        if (isRouteField && !isNonEmptyString(v)) continue;
        // "carried" was just confirmed to "answered"; use the pre-confirmation status.
        const was = state.status[f];
        if (!(was === "unset" || was === "carried" || isAsked || (routeTurn && isRouteField))) continue;
        (context as Record<string, unknown>)[f] = v;
        status[f] = "answered";
        appliedAny = true;
        if (isAsked) appliedAsked = true;
      }
      // A money amount answers the budget question, whichever question is open.
      if (isBudgetAmount(extracted.budget)) {
        const prev = state.status.budgetLevel;
        if (prev === "unset" || prev === "carried" || state.asked === "budgetLevel") {
          const b = extracted.budget;
          context.budget = { amountInr: b.amountInr, basis: b.basis, scope: "onGround", period: b.period === "day" ? "day" : "trip", raw: typeof b.raw === "string" ? b.raw : "" };
          status.budgetLevel = "answered";
          appliedAny = true;
          if (state.asked === "budgetLevel") appliedAsked = true;
        }
      }
      resolveBudgetLevelFromAmount(context);
      // Later suggestions replace earlier ones per field. Suggestions for fields no longer unset are dropped.
      const merged: SuggestedFields = { ...(state.suggested ?? {}) };
      const incoming = event.suggested ?? {};
      if (isCountValue(incoming.durationDays)) merged.durationDays = incoming.durationDays;
      if (incoming.travellers && isValidFieldValue("travellers", incoming.travellers)) {
        merged.travellers = { adults: incoming.travellers.adults, children: incoming.travellers.children };
      }
      if (status.durationDays !== "unset") delete merged.durationDays;
      if (status.travellers !== "unset") delete merged.travellers;
      const base: ChatIntakeState = { ...base0, context, status, phase: "collecting" };
      if (merged.durationDays !== undefined || merged.travellers !== undefined) base.suggested = merged;
      else delete base.suggested;
      const prefix = state.asked && !appliedAsked && !appliedAny ? REASK_PREFIX : undefined;
      return { ...finish(base, { prevAsked: state.asked, prefix }), navigate: false };
    }

    case "skip": {
      const asked = state.asked;
      if (asked === null) {
        // Nothing is open (summary or recap with no question): no change.
        return { state, message: state.phase === "summary" ? SUMMARY_TEXT : recapMessage(state), navigate: false };
      }
      if (SKIPPABLE.indexOf(asked) < 0) {
        return { state, message: `${SKIP_REFUSAL_TEXT} ${fallbackPhrase(asked)}`, navigate: false };
      }
      const base0 = confirmCarried(state);
      const status = { ...base0.status, [asked]: "skipped" as FieldStatus };
      const context = { ...base0.context };
      delete context[asked];
      if (asked === "budgetLevel") delete context.budget;
      const base: ChatIntakeState = { ...base0, context, status, phase: "collecting" };
      return { ...finish(base, { prevAsked: null }), navigate: false };
    }

    case "edit": {
      const context: TripContext = { ...state.context };
      const status = { ...state.status };
      if (hasValue(event.value)) {
        // An invalid value leaves the field unchanged.
        if (!isValidFieldValue(event.field, event.value)) {
          return { state, message: "", navigate: false };
        }
        (context as Record<string, unknown>)[event.field] = event.value;
        status[event.field] = "answered";
        if (event.field === "budgetLevel") delete context.budget;
      } else {
        delete context[event.field];
        status[event.field] = "unset";
        if (event.field === "budgetLevel") delete context.budget;
      }
      resolveBudgetLevelFromAmount(context);
      const base: ChatIntakeState = { ...state, context, status };
      return { ...finish(base, { prevAsked: state.asked }), navigate: false };
    }

    case "generate": {
      const originSet = isNonEmptyString(state.context.origin);
      if (originSet && isNonEmptyString(state.context.destination)) {
        return { state, message: "", navigate: true };
      }
      const missing: RequiredField = originSet ? "destination" : "origin";
      const status = { ...state.status };
      if (status[missing] !== "unset") status[missing] = "unset";
      const context = { ...state.context };
      delete context[missing];
      const base: ChatIntakeState = { ...state, context, status, phase: "collecting" };
      const next = nextUnset(base) as RequiredField; // origin/destination come first in order
      const reask = next === state.asked;
      const questionsAsked =
        reask || base.questionsAsked >= MAX_QUESTIONS ? base.questionsAsked : base.questionsAsked + 1;
      return {
        state: { ...base, asked: next, questionsAsked },
        message: fallbackPhrase(next),
        navigate: false,
      };
    }
  }
}
