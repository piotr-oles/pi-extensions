import { access, mkdir, readdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import {
  LEGACY_FRONTMATTER_KEYS,
  type OutdatedSubagent,
} from "./domain/subagent-templates-manager.js";

export const MIGRATE_COMMAND_NAME = "migrate-pi-subagents";

const MAX_NAME_LENGTH = 256;
const LEGACY_KEYS_SET: ReadonlySet<string> = new Set(LEGACY_FRONTMATTER_KEYS);

const CANONICAL_KEY_ORDER = [
  "name",
  "description",
  "model",
  "effort",
  "maxTurns",
  "graceTurns",
  "tools",
  "disallowedTools",
  "skills",
  "enabled",
] as const;

export interface MigrateOptions {
  readonly activeTools: readonly string[];
}

export interface MigratedFile {
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly moved: boolean;
  readonly notes: readonly string[];
}

export interface SkippedFile {
  readonly filePath: string;
  readonly reason: string;
}

export interface MigrationReport {
  readonly migrated: readonly MigratedFile[];
  readonly skipped: readonly SkippedFile[];
  readonly removedDirs: readonly string[];
}

export function formatOutdatedWarning(outdated: readonly OutdatedSubagent[]): string {
  const count = outdated.length;
  const noun = count === 1 ? "file" : "files";
  return `Found ${count} outdated subagent ${noun}. Run /${MIGRATE_COMMAND_NAME} to migrate them to the new agents/ format.`;
}

export function formatMigrationConfirmMessage(outdated: readonly OutdatedSubagent[]): string {
  const lines = outdated.map((item) => {
    if (item.reason.kind === "legacy_directory") {
      const targetPath = join(item.targetDir, basename(item.filePath));
      return `- Move & convert: ${item.filePath} -> ${targetPath}`;
    }
    return `- Update frontmatter: ${item.filePath} (${item.reason.keys.join(", ")})`;
  });

  return [
    "This will migrate the following subagent definition files to the new agents/ format:",
    "",
    ...lines,
    "",
    "Empty legacy subagents/ directories will be removed after moving files.",
  ].join("\n");
}

export function formatMigrationSummary(report: MigrationReport): string {
  const parts: string[] = [];
  if (report.migrated.length > 0) {
    const noun = report.migrated.length === 1 ? "file" : "files";
    parts.push(`Migrated ${report.migrated.length} subagent ${noun}.`);
  }
  if (report.skipped.length > 0) {
    const skippedDetails = report.skipped
      .map((s) => `${basename(s.filePath)} (${s.reason})`)
      .join("; ");
    parts.push(`Skipped ${report.skipped.length}: ${skippedDetails}.`);
  }
  const noted = report.migrated.filter((m) => m.notes.length > 0);
  if (noted.length > 0) {
    const noteDetails = noted
      .map((m) => `${basename(m.targetPath)}: ${m.notes.join(", ")}`)
      .join("; ");
    parts.push(`Review notes — ${noteDetails}.`);
  }
  return parts.join(" ") || "No files migrated.";
}

export async function migrateOutdatedSubagents(
  outdated: readonly OutdatedSubagent[],
  options: MigrateOptions,
): Promise<MigrationReport> {
  const migrated: MigratedFile[] = [];
  const skipped: SkippedFile[] = [];
  const candidateDirsToRemove = new Set<string>();

  for (const item of outdated) {
    const moved = item.reason.kind === "legacy_directory";
    const targetPath = moved ? join(item.targetDir, basename(item.filePath)) : item.filePath;

    if (moved && (await fileExists(targetPath))) {
      skipped.push({
        filePath: item.filePath,
        reason: `target already exists: ${targetPath}`,
      });
      continue;
    }

    let content: string;
    try {
      content = await readFile(item.filePath, "utf-8");
    } catch (error: unknown) {
      skipped.push({
        filePath: item.filePath,
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    let frontmatter: Record<string, unknown>;
    let body: string;
    try {
      const parsed = parseFrontmatter(content);
      frontmatter = parsed.frontmatter;
      body = parsed.body;
    } catch (error: unknown) {
      skipped.push({
        filePath: item.filePath,
        reason: `malformed YAML frontmatter (${error instanceof Error ? error.message : String(error)})`,
      });
      continue;
    }

    const fallbackName = basename(item.filePath, ".md");
    const transformed = transformFrontmatter(frontmatter, fallbackName, options.activeTools);
    if (!transformed.ok) {
      skipped.push({ filePath: item.filePath, reason: transformed.reason });
      continue;
    }

    const serialized = serializeTemplateMarkdown(transformed.frontmatter, body);
    await mkdir(dirname(targetPath), { recursive: true });
    await writeFile(targetPath, serialized, "utf-8");

    if (moved) {
      await unlink(item.filePath);
      candidateDirsToRemove.add(dirname(item.filePath));
    }

    migrated.push({
      sourcePath: item.filePath,
      targetPath,
      moved,
      notes: transformed.notes,
    });
  }

  const removedDirs: string[] = [];
  for (const dir of candidateDirsToRemove) {
    try {
      const remaining = await readdir(dir);
      if (remaining.length === 0) {
        await rmdir(dir);
        removedDirs.push(dir);
      }
    } catch {
      // Ignore cleanup errors for directories that no longer exist or cannot be removed.
    }
  }

  return { migrated, skipped, removedDirs };
}

type TransformResult =
  | { readonly ok: true; readonly frontmatter: Record<string, unknown>; readonly notes: string[] }
  | { readonly ok: false; readonly reason: string };

function transformFrontmatter(
  fm: Record<string, unknown>,
  fallbackName: string,
  activeTools: readonly string[],
): TransformResult {
  const notes: string[] = [];
  const next: Record<string, unknown> = {};

  const rawName =
    typeof fm.name === "string" && fm.name.trim().length > 0 ? fm.name.trim() : fallbackName;
  if (
    rawName.length === 0 ||
    rawName.length > MAX_NAME_LENGTH ||
    rawName.startsWith("-") ||
    rawName.includes(":")
  ) {
    return { ok: false, reason: `invalid agent name "${rawName}"` };
  }
  next.name = rawName;

  const rawDesc = typeof fm.description === "string" ? fm.description.trim() : "";
  if (rawDesc.length > 0) {
    next.description = rawDesc;
  } else {
    next.description = rawName;
    notes.push("defaulted missing description to agent name");
  }

  if (fm.model !== undefined && fm.model !== null) {
    next.model = fm.model;
  }

  const effort = fm.effort ?? fm.thinking;
  if (effort !== undefined && effort !== null) {
    next.effort = effort;
  }

  const maxTurns = fm.maxTurns ?? fm.max_turns;
  if (maxTurns !== undefined && maxTurns !== null) {
    next.maxTurns = maxTurns;
  }

  const graceTurns = fm.graceTurns ?? fm.grace_turns;
  if (graceTurns !== undefined && graceTurns !== null) {
    next.graceTurns = graceTurns;
  }

  const migratedTools = migrateTools(fm, activeTools, notes);
  if (migratedTools !== undefined) {
    next.tools = migratedTools;
  }

  if (fm.disallowedTools !== undefined && fm.disallowedTools !== null) {
    next.disallowedTools = fm.disallowedTools;
  }

  const migratedSkills = migrateSkills(fm);
  if (migratedSkills !== undefined) {
    next.skills = migratedSkills;
  }

  if (fm.enabled !== undefined && fm.enabled !== null) {
    next.enabled = fm.enabled;
  }

  for (const [key, value] of Object.entries(fm)) {
    if (key in next || LEGACY_KEYS_SET.has(key)) {
      continue;
    }
    if (value !== undefined && value !== null) {
      next[key] = value;
    }
  }

  return { ok: true, frontmatter: next, notes };
}

function migrateTools(
  fm: Record<string, unknown>,
  activeTools: readonly string[],
  notes: string[],
): unknown {
  const legacyTools = parseLegacyList(fm.included_tools);
  const legacySubagents = parseLegacyList(fm.included_subagents);
  const subagentEntry =
    legacySubagents && legacySubagents.length > 0
      ? `subagent(${legacySubagents.join(", ")})`
      : undefined;

  if (fm.tools !== undefined && fm.tools !== null) {
    if (!subagentEntry) {
      return fm.tools;
    }
    const existing = Array.isArray(fm.tools)
      ? fm.tools.map(String)
      : typeof fm.tools === "string"
        ? fm.tools
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    const hasSubagent = existing.some((t) => t.toLowerCase().startsWith("subagent"));
    return hasSubagent ? fm.tools : [...existing, subagentEntry];
  }

  if (legacyTools && legacyTools.length > 0) {
    if (!subagentEntry) {
      return legacyTools;
    }
    const nonSubagent = legacyTools.filter((t) => t.toLowerCase() !== "subagent");
    return [...nonSubagent, subagentEntry];
  }

  if (subagentEntry) {
    const nonSubagent = activeTools.filter((t) => t.toLowerCase() !== "subagent");
    notes.push("expanded tools from active tools for included_subagents — review tools list");
    return [...nonSubagent, subagentEntry];
  }

  return undefined;
}

function migrateSkills(fm: Record<string, unknown>): unknown {
  if (fm.skills !== undefined && fm.skills !== null) {
    return fm.skills;
  }
  const legacySkills = parseLegacyList(fm.included_skills);
  return legacySkills && legacySkills.length > 0 ? legacySkills : undefined;
}

function parseLegacyList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const items = value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed === "none") {
      return undefined;
    }
    const items = trimmed
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function serializeTemplateMarkdown(frontmatter: Record<string, unknown>, body: string): string {
  const orderedKeys = [
    ...CANONICAL_KEY_ORDER.filter((key) => key in frontmatter),
    ...Object.keys(frontmatter).filter(
      (key) => !(CANONICAL_KEY_ORDER as readonly string[]).includes(key),
    ),
  ];

  const lines = ["---"];
  for (const key of orderedKeys) {
    lines.push(serializeYamlField(key, frontmatter[key]));
  }
  lines.push("---");

  const trimmedBody = body.replace(/^\r?\n/, "");
  if (trimmedBody.length === 0) {
    return `${lines.join("\n")}\n`;
  }
  return `${lines.join("\n")}\n\n${trimmedBody}${trimmedBody.endsWith("\n") ? "" : "\n"}`;
}

function serializeYamlField(key: string, value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${key}: []`;
    }
    const items = value.map((item) => `  - ${serializeYamlScalar(item)}`);
    return `${key}:\n${items.join("\n")}`;
  }
  return `${key}: ${serializeYamlScalar(value)}`;
}

const SAFE_BARE_STRING = /^[A-Za-z0-9._/][A-Za-z0-9 ._/@()+-]*$/;
const YAML_RESERVED_WORDS = /^(true|false|null|yes|no|on|off|~)$/i;
const YAML_NUMBER_LIKE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

function serializeYamlScalar(value: unknown): string {
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  if (typeof value === "string") {
    if (
      value.length > 0 &&
      value === value.trim() &&
      SAFE_BARE_STRING.test(value) &&
      !YAML_RESERVED_WORDS.test(value) &&
      !YAML_NUMBER_LIKE.test(value) &&
      !value.includes(": ") &&
      !value.includes(" #")
    ) {
      return value;
    }
    return JSON.stringify(value);
  }
  return JSON.stringify(value);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
