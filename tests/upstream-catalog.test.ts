import { describe, expect, test } from "bun:test";
import { parseUpstreamGoCatalog, parseUpstreamGoModel } from "../src/upstream-catalog.js";

function row(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "qwen3-coder-next",
    minimumPlan: "individual-go",
    hidden: false,
    name: "Qwen3 Coder",
    context_length: 262144,
    maxOutputTokens: 65536,
    pricing: { inputCost: 1, outputCost: 2, cacheReadCost: 0.1, cacheWriteCost: 0.2 },
    ...overrides,
  };
}

describe("parseUpstreamGoModel sanitization", () => {
  test("strips control characters from the display label", () => {
    const model = parseUpstreamGoModel(row({ name: "Qwen\u001b[31m Coder\nNext\u0007" }));
    expect(model).toBeDefined();
    expect(model!.name).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(model!.name).toContain("Coder");
  });

  test("caps an oversized label", () => {
    const model = parseUpstreamGoModel(row({ name: "x".repeat(5000) }));
    expect(model!.name.length).toBeLessThanOrEqual(200);
  });

  test("rejects ids with interior whitespace or control characters", () => {
    expect(parseUpstreamGoModel(row({ id: "bad id" }))).toBeUndefined();
    expect(parseUpstreamGoModel(row({ id: "bad\u0007id" }))).toBeUndefined();
  });

  test("caps contextWindow at 1e8", () => {
    const model = parseUpstreamGoModel(row({ context_length: 1e308 }));
    expect(model!.contextWindow).toBeLessThanOrEqual(100_000_000);
  });
});

describe("parseUpstreamGoCatalog alias claiming", () => {
  test("first model wins a contested alias; later model drops it", () => {
    const payload = {
      data: [
        row({ id: "model-a", aliases: ["shared-alias"] }),
        row({ id: "model-b", aliases: ["shared-alias", "b-only"] }),
      ],
    };
    const models = parseUpstreamGoCatalog(payload);
    expect(models).toHaveLength(2);
    expect(models![0]!.aliases).toContain("shared-alias");
    expect(models![1]!.aliases).not.toContain("shared-alias");
    expect(models![1]!.aliases).toContain("b-only");
  });

  test("returns undefined for a malformed envelope", () => {
    expect(parseUpstreamGoCatalog({})).toBeUndefined();
    expect(parseUpstreamGoCatalog(null)).toBeUndefined();
  });
});
