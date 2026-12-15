import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type {
  AllowedSubagents,
  SubagentSource,
  SubagentTemplate,
  TemplateTools,
} from "./subagent-template.js";
import type { SubagentName } from "./types.js";

export const LEGACY_FRONTMATTER_KEYS = [
  "included_tools",
  "included_skills",
  "included_subagents",
  "thinking",
  "max_turns",
  "grace_turns",
] as const;

export type LegacyFrontmatterKey = (typeof LEGACY_FRONTMATTER_KEYS)[number];

export type OutdatedSubagentReason =
  | { readonly kind: "legacy_directory" }
  | { readonly kind: "legacy_keys"; readonly keys: readonly LegacyFrontmatterKey[] };

export interface OutdatedSubagent {
  readonly filePath: string;
  readonly targetDir: string;
  readonly source: SubagentSource;
  readonly reason: OutdatedSubagentReason;
}

const MAX_NAME_LENGTH = 256;

const THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export class SubagentTemplatesManager {
  static getGlobalDir(): string {
    return join(getAgentDir(), "agents");
  }

  static getProjectDir(cwd: string): string {
    return join(cwd, ".pi", "agents");
  }

  static getLegacyGlobalDir(): string {
    return join(getAgentDir(), "subagents");
  }

  static getLegacyProjectDir(cwd: string): string {
    return join(cwd, ".pi", "subagents");
  }

  private templates = new Map<string, SubagentTemplate>();
  private outdated: OutdatedSubagent[] = [];
  private enabled: Set<string> | null = null;
  private reloadSeq = 0;

  constructor(private cwd: string) {}

  async reload(cwd?: string): Promise<void> {
    if (cwd !== undefined) {
      this.cwd = cwd;
    }
    const targetCwd = this.cwd;
    const seq = ++this.reloadSeq;

    const globalDir = SubagentTemplatesManager.getGlobalDir();
    const projectDir = SubagentTemplatesManager.getProjectDir(targetCwd);
    const legacyGlobalDir = SubagentTemplatesManager.getLegacyGlobalDir();
    const legacyProjectDir = SubagentTemplatesManager.getLegacyProjectDir(targetCwd);

    const [globalResult, projectResult, legacyGlobal, legacyProject] = await Promise.all([
      this.loadFromDir(globalDir, "global"),
      this.loadFromDir(projectDir, "project"),
      this.scanLegacyDir(legacyGlobalDir, globalDir, "global"),
      this.scanLegacyDir(legacyProjectDir, projectDir, "project"),
    ]);

    if (seq !== this.reloadSeq) {
      return;
    }

    const nextTemplates = new Map<string, SubagentTemplate>();
    for (const [key, template] of globalResult.templates) {
      nextTemplates.set(key, template);
    }
    for (const [key, template] of projectResult.templates) {
      nextTemplates.set(key, template);
    }

    this.templates = nextTemplates;
    this.outdated = [
      ...legacyGlobal,
      ...legacyProject,
      ...globalResult.outdated,
      ...projectResult.outdated,
    ];
  }

  setEnabledTemplates(names: SubagentName[] | null): void {
    this.enabled = names ? new Set(names.map((n) => n.toLowerCase())) : null;
  }

  getTemplate(name: SubagentName): SubagentTemplate | undefined {
    const template = this.templates.get(name.toLowerCase());
    if (!template?.enabled) {
      return undefined;
    }
    if (this.enabled !== null && !this.enabled.has(template.name.toLowerCase())) {
      return undefined;
    }
    return template;
  }

  listTemplates(): SubagentTemplate[] {
    return Array.from(this.templates.values()).sort(
      (templateA, templateB) => this.scoreTemplate(templateB) - this.scoreTemplate(templateA),
    );
  }

  listEnabledTemplates(): SubagentTemplate[] {
    return this.listTemplates().filter(
      (t) => t.enabled && (this.enabled === null || this.enabled.has(t.name.toLowerCase())),
    );
  }

  listOutdated(): OutdatedSubagent[] {
    return [...this.outdated];
  }

  private scoreTemplate(template: SubagentTemplate): number {
    if (template.enabled) {
      return template.source === "project" ? 3 : 2;
    }
    return template.source === "project" ? 1 : 0;
  }

  private async loadFromDir(
    dir: string,
    source: SubagentSource,
  ): Promise<{ templates: Map<string, SubagentTemplate>; outdated: OutdatedSubagent[] }> {
    const templates = new Map<string, SubagentTemplate>();
    const outdated: OutdatedSubagent[] = [];

    const files = await readMarkdownFiles(dir);
    if (files.length === 0) {
      return { templates, outdated };
    }

    const contents = await Promise.all(
      files.map(async (file) => {
        const filePath = join(dir, file);
        try {
          const content = await readFile(filePath, "utf-8");
          return { filePath, content };
        } catch {
          return { filePath, content: undefined };
        }
      }),
    );

    for (const { filePath, content } of contents) {
      if (!content) {
        continue;
      }
      let parsed: ParsedTemplateResult;
      try {
        parsed = parseTemplateFile(filePath, content, source);
      } catch {
        continue;
      }
      if (parsed.kind === "outdated") {
        outdated.push({
          filePath,
          targetDir: dir,
          source,
          reason: { kind: "legacy_keys", keys: parsed.keys },
        });
      } else if (parsed.kind === "template") {
        templates.set(parsed.template.name.toLowerCase(), parsed.template);
      }
    }

    return { templates, outdated };
  }

  private async scanLegacyDir(
    dir: string,
    targetDir: string,
    source: SubagentSource,
  ): Promise<OutdatedSubagent[]> {
    const files = await readMarkdownFiles(dir);
    return files.map((file) => ({
      filePath: join(dir, file),
      targetDir,
      source,
      reason: { kind: "legacy_directory" },
    }));
  }
}

export type ParsedTemplateResult =
  | { readonly kind: "template"; readonly template: SubagentTemplate }
  | { readonly kind: "outdated"; readonly keys: readonly LegacyFrontmatterKey[] }
  | { readonly kind: "skip" };

export async function readMarkdownFiles(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = (await readdir(dir)).filter((file) => file.endsWith(".md")).sort();
  } catch {
    return [];
  }

  const checks = await Promise.all(
    entries.map(async (file) => {
      try {
        const info = await stat(join(dir, file));
        return info.isFile() ? file : undefined;
      } catch {
        return undefined;
      }
    }),
  );

  return checks.filter((file): file is string => file !== undefined);
}

export function parseTemplateFile(
  filePath: string,
  content: string,
  source: SubagentSource,
): ParsedTemplateResult {
  const { frontmatter: fm, body } = parseFrontmatter(content);

  const legacyKeys = LEGACY_FRONTMATTER_KEYS.filter((key) => key in fm);
  if (legacyKeys.length > 0) {
    return { kind: "outdated", keys: legacyKeys };
  }

  const name = parseValidName(fm.name);
  if (!name) {
    return { kind: "skip" };
  }

  const description = parseNonEmptyString(fm.description);
  if (!description) {
    return { kind: "skip" };
  }

  return {
    kind: "template",
    template: {
      name,
      description,
      tools: parseToolsField(fm.tools),
      disallowedTools: parseDisallowedToolsField(fm.disallowedTools),
      skills: parseSkillsField(fm.skills),
      model: parseModel(fm.model),
      effort: parseThinkingLevel(fm.effort),
      maxTurns: parseNonNegativeInt(fm.maxTurns),
      graceTurns: parseNonNegativeInt(fm.graceTurns),
      instructions: body.trim(),
      enabled: fm.enabled !== false,
      source,
      filePath,
    },
  };
}

function parseValidName(value: unknown): string | undefined {
  const name = parseNonEmptyString(value);
  if (!name) {
    return undefined;
  }
  if (name.length > MAX_NAME_LENGTH || name.startsWith("-") || name.includes(":")) {
    return undefined;
  }
  return name;
}

function parseNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseModel(value: unknown): string | undefined {
  const str = parseNonEmptyString(value);
  if (!str || str.toLowerCase() === "inherit") {
    return undefined;
  }
  return str;
}

function parseToolsField(value: unknown): TemplateTools {
  const rawItems = extractListItems(value, true);
  if (rawItems === undefined) {
    return { kind: "inherit" };
  }
  if (rawItems.length === 0) {
    return { kind: "allowlist", tools: [], subagents: { kind: "none" } };
  }

  const tools: string[] = [];
  const seenTools = new Set<string>();
  let allowAllSubagents = false;
  const subagentNames: string[] = [];
  const seenSubagents = new Set<string>();

  for (const item of rawItems) {
    const parsed = parseToolToken(item);
    if (!parsed) {
      continue;
    }
    if (parsed.name.toLowerCase() === "subagent") {
      if (parsed.args === undefined) {
        allowAllSubagents = true;
      } else {
        const names = parsed.args
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        for (const subName of names) {
          const key = subName.toLowerCase();
          if (!seenSubagents.has(key)) {
            seenSubagents.add(key);
            subagentNames.push(subName);
          }
        }
      }
    } else {
      const key = item.toLowerCase();
      if (!seenTools.has(key)) {
        seenTools.add(key);
        tools.push(item);
      }
    }
  }

  const subagents: AllowedSubagents = allowAllSubagents
    ? { kind: "all" }
    : subagentNames.length > 0
      ? { kind: "only", names: subagentNames }
      : { kind: "none" };

  return { kind: "allowlist", tools, subagents };
}

function parseDisallowedToolsField(value: unknown): string[] | undefined {
  const rawItems = extractListItems(value, true);
  if (!rawItems || rawItems.length === 0) {
    return undefined;
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    const baseName = stripToolSpecifier(item);
    if (!baseName) {
      continue;
    }
    const key = baseName.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(baseName);
    }
  }
  return result.length > 0 ? result : undefined;
}

function parseSkillsField(value: unknown): string[] | undefined {
  const rawItems = extractListItems(value, false);
  if (rawItems === undefined) {
    return undefined;
  }
  return rawItems;
}

function extractListItems(value: unknown, parenAware: boolean): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return [];
    }
    const parts = parenAware ? splitTopLevelComma(trimmed) : trimmed.split(",");
    return parts.map((item) => item.trim()).filter(Boolean);
  }
  return undefined;
}

function splitTopLevelComma(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "(") {
      depth++;
    } else if (ch === ")" && depth > 0) {
      depth--;
    } else if (ch === "," && depth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function parseToolToken(token: string): { name: string; args: string | undefined } | undefined {
  const trimmed = token.trim();
  if (!trimmed) {
    return undefined;
  }
  const openIdx = trimmed.indexOf("(");
  if (openIdx === -1) {
    return { name: trimmed, args: undefined };
  }
  if (!trimmed.endsWith(")")) {
    return { name: trimmed, args: undefined };
  }
  const name = trimmed.slice(0, openIdx).trim();
  if (!name) {
    return undefined;
  }
  return { name, args: trimmed.slice(openIdx + 1, -1) };
}

function stripToolSpecifier(token: string): string {
  const openIdx = token.indexOf("(");
  return (openIdx === -1 ? token : token.slice(0, openIdx)).trim();
}

function isThinkingLevel(value: string): value is ThinkingLevel {
  return THINKING_LEVELS.has(value as ThinkingLevel);
}

function parseThinkingLevel(value: unknown): ThinkingLevel | undefined {
  const str = parseNonEmptyString(value)?.toLowerCase();
  return str !== undefined && isThinkingLevel(str) ? str : undefined;
}

function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    const n = Number(trimmed);
    if (Number.isInteger(n) && n >= 0) {
      return n;
    }
  }
  return undefined;
}
