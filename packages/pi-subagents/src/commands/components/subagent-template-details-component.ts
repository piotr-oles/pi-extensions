import type { Theme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Container, matchesKey, Spacer, Text } from "@earendil-works/pi-tui";
import type { SubagentTemplate } from "../../domain/subagent-template.js";
import { formatFilePath } from "../../format.js";

const MAX_INSTRUCTION_LINES = 8;
const KEY_COLUMN_WIDTH = 18;

const THINKING_LEVEL_COLORS = {
  off: "thinkingOff",
  minimal: "thinkingMinimal",
  low: "thinkingLow",
  medium: "thinkingMedium",
  high: "thinkingHigh",
  xhigh: "thinkingXhigh",
  max: "thinkingMax",
} as const;

export class SubagentTemplateDetailsComponent implements Component {
  private readonly container: Container;

  onBack?: () => void;
  onConfirm?: (template: SubagentTemplate) => void;

  constructor(
    private readonly template: SubagentTemplate,
    private readonly theme: Theme,
  ) {
    this.container = new Container();

    const model = this.template.model ?? "inherit";
    const heading = `${this.theme.bold(this.theme.fg("accent", this.template.name))} · ${this.theme.fg("dim", model)}`;
    this.container.addChild(new Text(heading, 1, 0));

    if (this.template.filePath) {
      this.container.addChild(
        new Text(this.theme.fg("dim", formatFilePath(this.template.filePath)), 1, 0),
      );
    }

    this.container.addChild(new Spacer(1));

    this.container.addChild(new Text(this.theme.bold("Description"), 1, 0));
    const desc = this.template.description || "(no description)";
    const descBox = new Box(2, 0);
    descBox.addChild(new Text(this.theme.fg("text", desc), 0, 0));
    this.container.addChild(descBox);

    this.container.addChild(new Spacer(1));

    this.container.addChild(new Text(this.theme.bold("Configuration"), 1, 0));
    this.container.addChild(new DetailsRow("Model", model, this.theme));

    if (this.template.effort !== undefined) {
      const levelColor = THINKING_LEVEL_COLORS[this.template.effort] ?? "thinkingMedium";
      const levelStyled = this.theme.fg(levelColor, this.template.effort);
      this.container.addChild(new DetailsRow("Effort", levelStyled, this.theme));
    }

    if (this.template.maxTurns !== undefined) {
      this.container.addChild(
        new DetailsRow("Max turns", String(this.template.maxTurns), this.theme),
      );
    }

    if (this.template.graceTurns !== undefined) {
      this.container.addChild(
        new DetailsRow("Grace turns", String(this.template.graceTurns), this.theme),
      );
    }

    if (this.template.tools.kind === "allowlist") {
      const toolNames = [
        ...this.template.tools.tools,
        ...(this.template.tools.subagents.kind !== "none" ? ["subagent"] : []),
      ];
      const toolsText = toolNames.length > 0 ? toolNames.join(", ") : "(none)";
      this.container.addChild(new DetailsRow("Tools", toolsText, this.theme));
    }

    if (this.template.disallowedTools !== undefined && this.template.disallowedTools.length > 0) {
      this.container.addChild(
        new DetailsRow("Disallowed tools", this.template.disallowedTools.join(", "), this.theme),
      );
    }

    if (this.template.tools.kind === "allowlist") {
      if (this.template.tools.subagents.kind === "all") {
        this.container.addChild(new DetailsRow("Subagents", "all", this.theme));
      } else if (this.template.tools.subagents.kind === "only") {
        this.container.addChild(
          new DetailsRow("Subagents", this.template.tools.subagents.names.join(", "), this.theme),
        );
      }
    }

    if (this.template.skills !== undefined) {
      const skillsText =
        this.template.skills.length > 0 ? this.template.skills.join(", ") : "(none)";
      this.container.addChild(new DetailsRow("Skills", skillsText, this.theme));
    }

    if (this.template.instructions.trim().length > 0) {
      this.container.addChild(new Spacer(1));
      this.container.addChild(new Text(this.theme.bold("Instructions"), 1, 0));
      this.container.addChild(new InstructionsPreview(this.template.instructions, this.theme));
    }

    this.container.addChild(new Spacer(1));
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.onBack?.();
    } else if (matchesKey(data, "enter")) {
      this.onConfirm?.(this.template);
    }
  }

  render(width: number): readonly string[] {
    return this.container.render(width);
  }

  invalidate(): void {
    this.container.invalidate();
  }
}

class DetailsRow implements Component {
  private readonly box: Box;

  constructor(key: string, value: string, theme: Theme) {
    this.box = new Box(2, 0);
    const paddedKey = theme.fg("dim", key.padEnd(KEY_COLUMN_WIDTH));
    this.box.addChild(new Text(`${paddedKey}${value}`, 0, 0));
  }

  render(width: number): readonly string[] {
    return this.box.render(width);
  }

  invalidate(): void {
    this.box.invalidate();
  }
}

class InstructionsPreview implements Component {
  private readonly box: Box;

  constructor(instructions: string, theme: Theme) {
    this.box = new Box(2, 0);

    const lines = instructions.split("\n");
    const truncated = lines.length > MAX_INSTRUCTION_LINES;
    const visible = truncated ? lines.slice(0, MAX_INSTRUCTION_LINES) : lines;

    for (const line of visible) {
      this.box.addChild(new Text(theme.fg("dim", line), 0, 0));
    }

    if (truncated) {
      this.box.addChild(new Text(theme.fg("dim", "… (truncated)"), 0, 0));
    }
  }

  render(width: number): readonly string[] {
    return this.box.render(width);
  }

  invalidate(): void {
    this.box.invalidate();
  }
}
