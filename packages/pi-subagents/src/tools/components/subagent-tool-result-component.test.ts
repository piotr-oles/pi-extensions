import stripAnsi from "strip-ansi";
import { describe, expect, it } from "vitest";
import { makeDone, mockTheme } from "../../test-helpers.js";
import { SubagentToolResultComponent } from "./subagent-tool-result-component.js";

describe("SubagentToolResultComponent", () => {
  it.each([
    [0.012, "✓ 0 · $0.012 · 1.0s"],
    [0.0002, "✓ 0 · <$0.001 · 1.0s"],
    [0, "✓ 0 · 1.0s"],
    [undefined, "✓ 0 · 1.0s"],
  ])("renders done summary for cost %s", (cost, expected) => {
    const entry = { ...makeDone().toEntry(), cost, duration: 1_000 };
    const component = new SubagentToolResultComponent(entry, mockTheme, false, () => {});

    expect(stripAnsi(component.render(120)[0]).trimEnd()).toBe(expected);
  });

  it("renders multiline errors as a single-line summary", () => {
    const entry = {
      ...makeDone({
        result: {
          status: "error",
          error: "No API key found for google.\n\nUse /login to log into a provider via",
        },
      }).toEntry(),
      duration: 1_000,
    };
    const component = new SubagentToolResultComponent(entry, mockTheme, false, () => {});

    const summary = stripAnsi(component.render(120)[0]).trimEnd();

    expect(summary).toBe("✗ No API key found for google. · 0 · 1.0s");
  });
});
