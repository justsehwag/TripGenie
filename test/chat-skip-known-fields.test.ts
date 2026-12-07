import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ModelPrompt } from "@/lib/bedrock-model";
import * as bedrock from "@/lib/bedrock-model";
import { fallbackExtractForField as clientFallback } from "@/lib/intake-fallback";
import { groundExtraction } from "@/lib/extraction-grounding";
import { initialIntakeState, step } from "@/lib/chat-intake";
import type { RequiredField } from "@/lib/preference-controller";

/**
 * Bug condition exploration for chat-skip-known-fields (task 1).
 * EXPECTED TO FAIL on unfixed code. Runs the real pipeline, no network:
 * fallbackExtractForField (both copies) -> groundExtraction -> step.
 */

let fakeInvoke: (prompt: ModelPrompt) => Promise<string>;

vi.mock("@/lib/bedrock-model", async () => {
  const actual = await vi.importActual<typeof import("@/lib/bedrock-model")>("@/lib/bedrock-model");
  return { ...actual, createBedrockInvoke: () => (prompt: ModelPrompt) => fakeInvoke(prompt) };
});

import { POST } from "@/app/api/ai/route";

beforeEach(() => {
  fakeInvoke = async () => "";
});

const COPIES: Array<[string, (t: string, c: object, f: RequiredField | undefined) => Record<string, unknown>]> = [
  ["intake-fallback", (t, c, f) => clientFallback(t, c, f) as Record<string, unknown>],
  ["bedrock-model", (t, c, f) => bedrock.fallbackExtractForField(t, c, f) as Record<string, unknown>],
];

function run(
  copy: (typeof COPIES)[number][1],
  text: string,
  asked: RequiredField,
) {
  const extracted = copy(text, {}, asked);
  const g = groundExtraction({ text, asked, extracted: extracted as never });
  const fields = g.fields as Record<string, unknown>;
  const s = step(initialIntakeState(), { type: "text", text, extracted: g.fields, routeOnly: g.routeOnly });
  const captured = Object.values(s.state.status).filter((v) => v === "answered").length;
  return { fields, s, captured };
}

async function extractApi(body: Record<string, unknown>) {
  const res = await POST(
    new Request("http://localhost/api/ai", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "extract", ...body }),
    }),
  );
  return (await res.json()) as { fields: Record<string, unknown>; suggested?: Record<string, unknown>; source: string };
}

const BALI = "planning a short trip to Bali with friends";

describe.each(COPIES)("Bali message via %s", (_name, copy) => {
  it("captures destination Bali", () => {
    expect(run(copy, BALI, "origin").fields.destination).toBe("Bali");
  });
  it("does not store the sentence as origin", () => {
    expect(run(copy, BALI, "origin").fields.origin).toBeUndefined();
  });
  it("asks origin next with count 1 and never asks destination", () => {
    const { s, captured } = run(copy, BALI, "origin");
    expect(s.state.asked).toBe("origin");
    expect(captured).toBe(1);
    expect(s.message).not.toMatch(/travel to/i);
  });
});

describe.each(COPIES)("phrase variants via %s", (_name, copy) => {
  it.each(["going to Bali", "visiting Bali", "Bali trip", "trip to Bali with friends"])(
    "destination from %s",
    (text) => {
      const { fields } = run(copy, text, "origin");
      expect(fields.destination).toBe("Bali");
      expect(fields.origin).toBeUndefined();
    },
  );
  it.each(["flying out of Delhi", "from Delhi"])("origin from %s", (text) => {
    expect(run(copy, text, "destination").fields.origin).toBe("Delhi");
  });
});

describe("handleExtract with Bedrock rejecting", () => {
  it("still returns destination Bali and no sentence origin", async () => {
    fakeInvoke = async () => {
      throw new Error("bedrock unreachable");
    };
    const json = await extractApi({ text: BALI, asked: "origin" });
    expect(json.fields.destination).toBe("Bali");
    expect(json.fields.origin).toBeUndefined();
  });
});

describe("vague duration and party suggestions", () => {
  it.each([
    ["short trip to Bali", 4],
    ["weekend trip to Goa", 3],
  ])("suggests days for %s", async (text, days) => {
    fakeInvoke = async () => "";
    const json = await extractApi({ text, asked: "origin" });
    expect(json.suggested?.durationDays).toBe(days);
    expect(json.fields.durationDays).toBeUndefined();
  });
  it("suggests a party for 'with friends'", async () => {
    fakeInvoke = async () => "";
    const json = await extractApi({ text: BALI, asked: "origin" });
    expect(json.suggested?.travellers).toEqual({ adults: 4, children: 0 });
    expect(json.fields.travellers).toBeUndefined();
  });
});

describe("budget amounts", () => {
  const MSG = "planning a short trip to Bali with friends, budget 1 lakh";

  it("captures destination, budget, suggestions and asks origin next", async () => {
    fakeInvoke = async () => "";
    const json = await extractApi({ text: MSG, asked: "origin" });
    expect(json.fields.destination).toBe("Bali");
    expect(json.fields.budget).toMatchObject({ amountInr: 100000, basis: "total", scope: "onGround", period: "trip" });
    expect(json.suggested?.durationDays).toBe(4);
    expect(json.suggested?.travellers).toEqual({ adults: 4, children: 0 });
    expect(json.fields.origin).toBeUndefined();
  });

  it.each(COPIES)("grounded pipeline keeps the budget via %s", (_n, copy) => {
    const { fields, s } = run(copy, MSG, "origin");
    expect(fields.budget).toMatchObject({ amountInr: 100000, basis: "total", scope: "onGround", period: "trip" });
    expect(s.state.asked).toBe("origin");
  });

  it("parses 'Rs 80k' as INR 80,000 total when asked origin", async () => {
    fakeInvoke = async () => "";
    const json = await extractApi({ text: "Rs 80k", asked: "origin" });
    expect(json.fields.budget).toMatchObject({ amountInr: 80000, basis: "total", scope: "onGround", period: "trip" });
  });

  it("parses '1 lakh' with Bedrock rejecting (asked budgetLevel)", async () => {
    fakeInvoke = async () => {
      throw new Error("bedrock unreachable");
    };
    const json = await extractApi({ text: "1 lakh", asked: "budgetLevel" });
    expect(json.fields.budget).toMatchObject({ amountInr: 100000, basis: "total", scope: "onGround", period: "trip" });
  });

  it.each(COPIES)("'1 lakh' asked budgetLevel is captured via %s", (_n, copy) => {
    expect(run(copy, "1 lakh", "budgetLevel").fields.budget).toMatchObject({ amountInr: 100000, scope: "onGround", period: "trip" });
  });

  it.each(COPIES)("bare '1' asked budgetLevel is not captured as an amount via %s", (_n, copy) => {
    const { fields } = run(copy, "1", "budgetLevel");
    expect(fields.budget).toBeUndefined();
  });
});
