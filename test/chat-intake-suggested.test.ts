import { describe, expect, it } from "vitest";
import { REASK_PREFIX, initialIntakeState, step, type ChatIntakeState } from "@/lib/chat-intake";
import { fallbackPhrase } from "@/lib/intake-fallback";

const SUGG = { durationDays: 4, travellers: { adults: 4, children: 0 } };

/** Origin and destination answered, duration is the open question with suggestions pending. */
function atDuration(): { state: ChatIntakeState; message: string } {
  let r = step(initialIntakeState(), {
    type: "text",
    text: "planning a short trip to Bali with friends",
    extracted: { destination: "Bali" },
    suggested: SUGG,
  });
  expect(r.state.asked).toBe("origin");
  r = step(r.state, { type: "text", text: "From Delhi", extracted: { origin: "Delhi" } });
  return r;
}

describe("chat intake suggested values", () => {
  it("keeps suggestions out of context and leaves the field unset", () => {
    const r = step(initialIntakeState(), {
      type: "text",
      text: "short trip to Bali with friends",
      extracted: { destination: "Bali" },
      suggested: SUGG,
    });
    expect(r.state.suggested).toEqual(SUGG);
    expect(r.state.context.durationDays).toBeUndefined();
    expect(r.state.context.travellers).toBeUndefined();
    expect(r.state.status.durationDays).toBe("unset");
    expect(r.state.status.travellers).toBe("unset");
  });

  it("asks a confirm question for the duration", () => {
    const r = atDuration();
    expect(r.state.asked).toBe("durationDays");
    expect(r.message).toBe("A short trip - shall we plan 4 days? Say yes or tell me the number of days.");
  });

  it("asks a confirm question for travellers", () => {
    let r = atDuration();
    r = step(r.state, { type: "text", text: "5 days", extracted: { durationDays: 5 } });
    expect(r.state.asked).toBe("travellers");
    expect(r.message).toBe("Travelling with friends - shall I plan for 4 adults? Say yes or tell me how many.");
  });

  it.each(["yes", "Yes!", "sure", "ok", "Sounds good", "Confirm 4 days"])("%s accepts the suggestion", (text) => {
    const r = step(atDuration().state, { type: "text", text, extracted: {} });
    expect(r.state.context.durationDays).toBe(4);
    expect(r.state.status.durationDays).toBe("answered");
    expect(r.state.asked).toBe("travellers");
    expect(r.message.startsWith(REASK_PREFIX)).toBe(false);
  });

  it("accepts the travellers suggestion with the confirm chip", () => {
    let r = atDuration();
    r = step(r.state, { type: "text", text: "5 days", extracted: { durationDays: 5 } });
    r = step(r.state, { type: "text", text: "Confirm 4 adults", extracted: {} });
    expect(r.state.context.travellers).toEqual({ adults: 4, children: 0 });
    expect(r.state.status.travellers).toBe("answered");
  });

  it("lets an explicit number override the suggestion", () => {
    const r = step(atDuration().state, { type: "text", text: "7 days", extracted: { durationDays: 7 } });
    expect(r.state.context.durationDays).toBe(7);
    expect(r.state.suggested?.durationDays).toBeUndefined();
  });

  it("replaces an earlier suggestion with a later one and ignores answered fields", () => {
    const r1 = step(initialIntakeState(), { type: "text", text: "hi", extracted: {}, suggested: { durationDays: 4 } });
    const r2 = step(r1.state, { type: "text", text: "weekend", extracted: {}, suggested: { durationDays: 3 } });
    expect(r2.state.suggested?.durationDays).toBe(3);
    const r3 = step(r2.state, { type: "text", text: "From Delhi", extracted: { origin: "Delhi", durationDays: 6 }, suggested: { durationDays: 5 } });
    expect(r3.state.context.durationDays).toBe(6);
    expect(r3.state.suggested?.durationDays).toBeUndefined();
  });

  it("keeps today's filler behaviour when no suggestion is pending", () => {
    const s0 = initialIntakeState();
    const r = step(s0, { type: "text", text: "ok", extracted: {} });
    expect(r.message).toBe(`${REASK_PREFIX} ${fallbackPhrase("origin")}`);
    expect(r.state.suggested).toBeUndefined();
    expect(r.state.status.origin).toBe("unset");
  });

  it("does not accept a suggestion for a field that is not the open question", () => {
    const r1 = step(initialIntakeState(), { type: "text", text: "trip", extracted: {}, suggested: SUGG });
    const r2 = step(r1.state, { type: "text", text: "yes", extracted: {} });
    expect(r2.state.context.durationDays).toBeUndefined();
    expect(r2.message.startsWith(REASK_PREFIX)).toBe(true);
  });
});
