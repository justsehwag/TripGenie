import { describe, it, expect } from "vitest";
import { parseParty } from "../lib/party-parse";
import { fallbackExtractForField } from "../lib/bedrock-model";
import { fallbackExtractForField as intakeFallback } from "../lib/intake-fallback";
import { extractKnownFields } from "../lib/message-fields";

const ctx = {} as never;

describe("parseParty", () => {
  it("reads roles and kids: 3 kids and 1 father", () => {
    expect(parseParty("3 kids and 1 father")).toEqual({ adults: 1, children: 3 });
  });
  it("keeps explicit counts", () => {
    expect(parseParty("2 adults 1 child")).toEqual({ adults: 2, children: 1 });
    expect(parseParty("2 adults and 2 kids")).toEqual({ adults: 2, children: 2 });
  });
  it("keeps keywords", () => {
    expect(parseParty("solo")).toEqual({ adults: 1, children: 0 });
    expect(parseParty("just me")).toEqual({ adults: 1, children: 0 });
    expect(parseParty("couple")).toEqual({ adults: 2, children: 0 });
    expect(parseParty("honeymoon")).toEqual({ adults: 2, children: 0 });
    expect(parseParty("family")).toEqual({ adults: 4, children: 0 });
    expect(parseParty("family of 5")).toEqual({ adults: 5, children: 0 });
    expect(parseParty("4 people")).toEqual({ adults: 4, children: 0 });
    expect(parseParty("3")).toEqual({ adults: 3, children: 0 });
  });
  it("counts number words and articles", () => {
    expect(parseParty("three kids and a father")).toEqual({ adults: 1, children: 3 });
    expect(parseParty("two parents and an infant")).toEqual({ adults: 2, children: 1 });
  });
  it("counts parents without a number as 2", () => {
    expect(parseParty("my parents")).toEqual({ adults: 2, children: 0 });
    expect(parseParty("grandparents")).toEqual({ adults: 2, children: 0 });
  });
  it("adds self only with a party word", () => {
    expect(parseParty("me and my wife")).toEqual({ adults: 2, children: 0 });
    expect(parseParty("me with 2 kids")).toEqual({ adults: 1, children: 2 });
    expect(parseParty("two of us with 2 kids")).toEqual({ adults: 2, children: 2 });
    expect(parseParty("I want to go to Goa")).toBeNull();
  });
  it("is null for children only", () => {
    expect(parseParty("3 kids")).toBeNull();
    expect(parseParty("kids")).toBeNull();
  });
  it("uses word boundaries", () => {
    expect(parseParty("season")).toBeNull();
    expect(parseParty("a person")).toEqual({ adults: 1, children: 0 });
    expect(parseParty("trip to Manali in the season")).toBeNull();
    expect(parseParty("Bali trip, I think")).toBeNull();
    expect(parseParty("discuss it")).toBeNull();
  });
  it("ignores durations, money and ages", () => {
    expect(parseParty("5 days")).toBeNull();
    expect(parseParty("3 nights")).toBeNull();
    expect(parseParty("2 lakh")).toBeNull();
    expect(parseParty("10k")).toBeNull();
    expect(parseParty("2 adults, kids aged 5 and 8")).toEqual({ adults: 2, children: 2 });
    expect(parseParty("2 adults and 2 kids aged 5 and 8, 5 days, 2 lakh")).toEqual({ adults: 2, children: 2 });
  });
  it("caps at 20", () => {
    expect(parseParty("50 adults")).toEqual({ adults: 20, children: 0 });
  });
});

describe("chat-level travellers", () => {
  it("bedrock fallback records 1 adult 3 children", () => {
    const r = fallbackExtractForField("3 kids and 1 father", ctx, "travellers");
    expect(r.travellers).toEqual({ adults: 1, children: 3 });
  });
  it("intake fallback records 1 adult 3 children", () => {
    const r = intakeFallback("3 kids and 1 father", ctx, "travellers");
    expect(r.travellers).toEqual({ adults: 1, children: 3 });
  });
  it("extractKnownFields reads the party from a sentence", () => {
    const k = extractKnownFields("Bali trip, 3 kids and 1 father");
    expect(k.fields.travellers).toEqual({ adults: 1, children: 3 });
  });
  it("friends stay suggested, 4 friends stay fixed", () => {
    const f = extractKnownFields("Goa with friends");
    expect(f.fields.travellers).toBeUndefined();
    expect(f.suggested.travellers).toEqual({ adults: 4, children: 0 });
    expect(extractKnownFields("Goa with 4 friends").fields.travellers).toEqual({ adults: 4, children: 0 });
  });
});
