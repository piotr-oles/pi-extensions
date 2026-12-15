import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildModelKey, findModel } from "./subagent-model.js";

function makeRegistry(
  models: Array<{ provider: string; id: string; name: string }>,
): ModelRegistry {
  return {
    getAvailable: () => models as unknown as Model<Api>[],
  } as unknown as ModelRegistry;
}

describe("findModel", () => {
  const registry = makeRegistry([
    { provider: "anthropic", id: "claude-opus-4-5", name: "Claude Opus 4.5" },
    { provider: "openai", id: "gpt-5", name: "GPT-5" },
  ]);

  it("matches exact provider / id key", () => {
    expect(findModel(registry, buildModelKey("anthropic", "claude-opus-4-5"))?.id).toBe(
      "claude-opus-4-5",
    );
  });

  it("matches provider/id format without spaces", () => {
    expect(findModel(registry, "anthropic/claude-opus-4-5")?.id).toBe("claude-opus-4-5");
  });

  it("matches bare model id and substring", () => {
    expect(findModel(registry, "gpt-5")?.id).toBe("gpt-5");
    expect(findModel(registry, "opus")?.id).toBe("claude-opus-4-5");
  });

  it("returns undefined for omitted or inherit", () => {
    expect(findModel(registry, undefined)).toBeUndefined();
    expect(findModel(registry, "inherit")).toBeUndefined();
    expect(findModel(registry, "INHERIT")).toBeUndefined();
  });
});
