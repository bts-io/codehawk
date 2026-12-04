import { describe, expect, it } from "vitest";
import { MODEL_CATALOG } from "@codehawk/shared";
import { PRICES } from "./prices.ts";

describe("setup page model catalog", () => {
  it("lists exactly the priced models", () => {
    const listed = Object.values(MODEL_CATALOG).flat().sort();
    expect(listed).toEqual(Object.keys(PRICES).sort());
  });

  it("groups models under their provider", () => {
    expect(MODEL_CATALOG.anthropic.every((m: string) => m.startsWith("claude-"))).toBe(true);
    expect(MODEL_CATALOG.openai.every((m: string) => m.startsWith("gpt-"))).toBe(true);
    expect(MODEL_CATALOG.google.every((m: string) => m.startsWith("gemini-"))).toBe(true);
  });
});
