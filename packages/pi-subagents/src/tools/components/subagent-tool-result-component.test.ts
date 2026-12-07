import stripAnsi from "strip-ansi";
import { describe, expect, it } from "vitest";
import { makeDone, makeQueued, makeRunning, mockTheme } from "../../test-helpers.js";
import { SubagentToolResultComponent } from "./subagent-tool-result-component.js";

describe("SubagentToolResultComponent", () => {
  it.each([
    [0.012, "✓ 0 · ↑3 ↓0 · $0.012 · 1.0s"],
    [0.0002, "✓ 0 · ↑3 ↓0 · <$0.001 · 1.0s"],
    [0, "✓ 0 · ↑3 ↓0 · 1.0s"],
    [undefined, "✓ 0 · ↑3 ↓0 · 1.0s"],
  ])("renders done summary for cost %s", (cost, expected) => {
    const entry = { ...makeDone().toEntry(), cost, duration: 1_000, prompt: "Review this" };
    const component = new SubagentToolResultComponent(entry, mockTheme, false, () => {});

    expect(stripAnsi(component.render(120)[0]).trimEnd()).toBe(expected);
  });

  it("shows prompt tokens while running and adds reply tokens when done", () => {
    const prompt = "word".repeat(96);
    const queued = makeQueued({ prompt }).toEntry();
    const done = {
      ...makeDone({
        result: { status: "completed", message: "word".repeat(7_700), steered: false },
      }).toEntry(),
      duration: 1_000,
      prompt,
    };
    const onInvalidate = () => {};
    const component = new SubagentToolResultComponent(queued, mockTheme, false, onInvalidate);

    expect(stripAnsi(component.render(120)[0]).trimEnd()).toBe("◌ queued");

    component.update(makeRunning({ prompt }).toEntry(), mockTheme, false, onInvalidate);
    try {
      expect(stripAnsi(component.render(120)[0]).trimEnd()).toBe("⠋ 0 · ↑96");
      expect(stripAnsi(component.render(9)[0]).trimEnd()).toBe("⠋ 0");
    } finally {
      component.update(done, mockTheme, false, onInvalidate);
    }
    expect(stripAnsi(component.render(23)[0]).trimEnd()).toBe("✓ 0 · ↑96 ↓7.7k · 1.0s");
    expect(stripAnsi(component.render(22)[0]).trimEnd()).toBe("✓ 0 · 1.0s");

    component.update(done, mockTheme, true, onInvalidate);
    expect(stripAnsi(component.render(120)[1]).trimEnd()).toBe("✓ 0 · ↑96 ↓7.7k · 1.0s");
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
      prompt: "Review this",
    };
    const component = new SubagentToolResultComponent(entry, mockTheme, false, () => {});

    const summary = stripAnsi(component.render(120)[0]).trimEnd();

    expect(summary).toBe("✗ No API key found for google. · 0 · ↑3 ↓0 · 1.0s");
  });
});
