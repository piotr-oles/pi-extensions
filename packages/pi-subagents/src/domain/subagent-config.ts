import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { CustomEntry, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_INIT_ENTRY_TYPE } from "../constants.js";
import type { AllowedSubagents, SubagentTemplate, TemplateTools } from "./subagent-template.js";

export const MAX_SUBAGENT_DEPTH = 3;

const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";
const DEFAULT_GRACE_TURNS = 5;

export interface SubagentEntry {
  readonly config: SubagentConfig;
}

export interface SubagentConfig {
  readonly template: SubagentTemplate;
  readonly model: string | undefined;
  readonly thinkingLevel: ThinkingLevel;
  readonly maxTurns?: number;
  readonly graceTurns: number;
  readonly depth: number;
  readonly includedTools: string[];
  readonly includedSubagents: string[] | null;
}

export function readSubagentConfig(ctx: ExtensionContext): SubagentConfig | undefined {
  const entries = ctx.sessionManager.getEntries();
  const initEntry = entries.find(
    (e): e is CustomEntry<SubagentEntry> =>
      e.type === "custom" && e.customType === SUBAGENT_INIT_ENTRY_TYPE,
  );
  return normalizeSubagentConfig(initEntry?.data?.config);
}

interface LegacyTemplateShape {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly instructions?: unknown;
  readonly tools?: unknown;
  readonly disallowedTools?: unknown;
  readonly allowedSubagents?: unknown;
  readonly skills?: unknown;
  readonly model?: unknown;
  readonly effort?: unknown;
  readonly maxTurns?: unknown;
  readonly graceTurns?: unknown;
  readonly enabled?: unknown;
  readonly source?: unknown;
  readonly filePath?: unknown;
  readonly includedTools?: unknown;
  readonly includedSkills?: unknown;
  readonly includedSubagents?: unknown;
  readonly thinkingLevel?: unknown;
}

export function normalizeSubagentConfig(raw: unknown): SubagentConfig | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const candidate = raw as Partial<SubagentConfig> & { template?: unknown };
  if (typeof candidate.template !== "object" || candidate.template === null) {
    return undefined;
  }

  return {
    template: normalizeSubagentTemplate(candidate.template as LegacyTemplateShape),
    model: typeof candidate.model === "string" ? candidate.model : undefined,
    thinkingLevel: candidate.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
    maxTurns: typeof candidate.maxTurns === "number" ? candidate.maxTurns : undefined,
    graceTurns:
      typeof candidate.graceTurns === "number" ? candidate.graceTurns : DEFAULT_GRACE_TURNS,
    depth: typeof candidate.depth === "number" && candidate.depth >= 1 ? candidate.depth : 1,
    includedTools: Array.isArray(candidate.includedTools) ? [...candidate.includedTools] : [],
    includedSubagents:
      candidate.includedSubagents === null
        ? null
        : Array.isArray(candidate.includedSubagents)
          ? [...candidate.includedSubagents]
          : [],
  };
}

function normalizeSubagentTemplate(raw: LegacyTemplateShape): SubagentTemplate {
  const skills = normalizeStringArray(raw.skills) ?? normalizeStringArray(raw.includedSkills);
  const effort = (raw.effort ?? raw.thinkingLevel) as ThinkingLevel | undefined;

  return {
    name: typeof raw.name === "string" ? raw.name : "",
    description: typeof raw.description === "string" ? raw.description : "",
    instructions: typeof raw.instructions === "string" ? raw.instructions : "",
    tools: normalizeTemplateTools(raw),
    disallowedTools: normalizeStringArray(raw.disallowedTools),
    skills,
    model: typeof raw.model === "string" ? raw.model : undefined,
    effort,
    maxTurns: typeof raw.maxTurns === "number" ? raw.maxTurns : undefined,
    graceTurns: typeof raw.graceTurns === "number" ? raw.graceTurns : undefined,
    enabled: raw.enabled !== false,
    source: raw.source === "project" ? "project" : "global",
    filePath: typeof raw.filePath === "string" ? raw.filePath : undefined,
  };
}

function normalizeTemplateTools(raw: LegacyTemplateShape): TemplateTools {
  if (isTemplateTools(raw.tools)) {
    return raw.tools;
  }

  const legacyTools = normalizeStringArray(raw.tools) ?? normalizeStringArray(raw.includedTools);
  const legacySubagents = normalizeLegacySubagents(raw.allowedSubagents, raw.includedSubagents);

  if (legacyTools === undefined && legacySubagents.kind === "none") {
    return { kind: "inherit" };
  }

  return {
    kind: "allowlist",
    tools: (legacyTools ?? []).filter((t) => t.toLowerCase() !== "subagent"),
    subagents: legacySubagents,
  };
}

function isTemplateTools(value: unknown): value is TemplateTools {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const kind = (value as { kind?: unknown }).kind;
  return kind === "inherit" || kind === "allowlist";
}

function normalizeLegacySubagents(
  allowedSubagents: unknown,
  includedSubagents: unknown,
): AllowedSubagents {
  if (typeof allowedSubagents === "object" && allowedSubagents !== null) {
    const candidate = allowedSubagents as Partial<AllowedSubagents>;
    if (candidate.kind === "all" || candidate.kind === "none") {
      return { kind: candidate.kind };
    }
    if (candidate.kind === "only" && Array.isArray(candidate.names)) {
      return { kind: "only", names: [...candidate.names] };
    }
  }
  const names = normalizeStringArray(includedSubagents);
  if (names && names.length > 0) {
    return { kind: "only", names };
  }
  return { kind: "none" };
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((item): item is string => typeof item === "string");
}
