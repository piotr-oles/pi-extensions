import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { stringify as stringifyYaml } from "yaml";
import type { SubagentSource } from "./domain/subagent-template.js";
import {
  LEGACY_FRONTMATTER_KEYS,
  type OutdatedSubagent,
  parseTemplateFile,
  readMarkdownFiles,
} from "./domain/subagent-templates-manager.js";

export const MIGRATE_COMMAND_NAME = "migrate-pi-subagents";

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
): Promise<MigrationReport> {
  const migrated: MigratedFile[] = [];
  const skipped: SkippedFile[] = [];
  const candidateDirsToRemove = new Set<string>();
  const namesByTargetDir = await indexExistingTemplateNames(outdated);

  for (const item of outdated) {
    const moved = item.reason.kind === "legacy_directory";
    const targetPath = moved ? join(item.targetDir, basename(item.filePath)) : item.filePath;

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
    const transformed = transformFrontmatter(frontmatter, fallbackName);
    if (!transformed.ok) {
      skipped.push({ filePath: item.filePath, reason: transformed.reason });
      continue;
    }

    let serialized: string;
    try {
      serialized = serializeTemplateMarkdown(transformed.frontmatter, body);
    } catch (error: unknown) {
      skipped.push({
        filePath: item.filePath,
        reason: `failed to serialize YAML (${error instanceof Error ? error.message : String(error)})`,
      });
      continue;
    }

    const validated = validateMigratedContent(targetPath, serialized, item.source);
    if (!validated.ok) {
      skipped.push({ filePath: item.filePath, reason: validated.reason });
      continue;
    }

    const dirNames = namesByTargetDir.get(item.targetDir) ?? new Map<string, string>();
    const lowerName = validated.name.toLowerCase();
    const existingOwner = dirNames.get(lowerName);
    if (existingOwner !== undefined && existingOwner !== targetPath) {
      skipped.push({
        filePath: item.filePath,
        reason: `name "${validated.name}" conflicts with existing template in ${basename(existingOwner)}`,
      });
      continue;
    }

    const writeResult = await writeMigratedFile(item.filePath, targetPath, serialized, moved);
    if (!writeResult.ok) {
      skipped.push({ filePath: item.filePath, reason: writeResult.reason });
      continue;
    }

    dirNames.set(lowerName, targetPath);
    namesByTargetDir.set(item.targetDir, dirNames);

    const notes = [...transformed.notes, ...writeResult.notes];
    if (moved && writeResult.sourceDeleted) {
      candidateDirsToRemove.add(dirname(item.filePath));
    }

    migrated.push({
      sourcePath: item.filePath,
      targetPath,
      moved,
      notes,
    });
  }

  const removedDirs = await removeEmptyDirs(candidateDirsToRemove);
  return { migrated, skipped, removedDirs };
}

type TransformResult =
  | { readonly ok: true; readonly frontmatter: Record<string, unknown>; readonly notes: string[] }
  | { readonly ok: false; readonly reason: string };

function transformFrontmatter(fm: Record<string, unknown>, fallbackName: string): TransformResult {
  const notes: string[] = [];
  const next: Record<string, unknown> = {};

  const rawName =
    typeof fm.name === "string" && fm.name.trim().length > 0 ? fm.name.trim() : fallbackName;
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

  const toolsResult = migrateTools(fm, notes);
  if (!toolsResult.ok) {
    return toolsResult;
  }
  if (toolsResult.tools !== undefined) {
    next.tools = toolsResult.tools;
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
    if (value !== undefined) {
      next[key] = value;
    }
  }

  return { ok: true, frontmatter: next, notes };
}

type MigrateToolsResult =
  | { readonly ok: true; readonly tools: unknown }
  | { readonly ok: false; readonly reason: string };

function migrateTools(fm: Record<string, unknown>, notes: string[]): MigrateToolsResult {
  const legacyTools = parseLegacyList(fm.included_tools);
  const legacySubagents = parseLegacyList(fm.included_subagents);
  const subagentEntry =
    legacySubagents && legacySubagents.length > 0
      ? `subagent(${legacySubagents.join(", ")})`
      : undefined;

  if (fm.tools !== undefined && fm.tools !== null) {
    if (!subagentEntry) {
      return { ok: true, tools: fm.tools };
    }
    const existing = Array.isArray(fm.tools)
      ? fm.tools.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean)
      : typeof fm.tools === "string"
        ? fm.tools
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    const hasScopedSubagent = existing.some((t) => t.toLowerCase().startsWith("subagent("));
    if (hasScopedSubagent) {
      return { ok: true, tools: fm.tools };
    }
    const hasBareSubagent = existing.some((t) => t.toLowerCase() === "subagent");
    if (hasBareSubagent) {
      return {
        ok: true,
        tools: existing.map((t) => (t.toLowerCase() === "subagent" ? subagentEntry : t)),
      };
    }
    notes.push("dropped included_subagents because tools did not include subagent");
    return { ok: true, tools: fm.tools };
  }

  if (legacyTools && legacyTools.length > 0) {
    const hadSubagent = legacyTools.some((t) => t.toLowerCase() === "subagent");
    const nonSubagent = legacyTools.filter((t) => t.toLowerCase() !== "subagent");

    if (!subagentEntry) {
      return { ok: true, tools: nonSubagent };
    }
    if (hadSubagent) {
      return { ok: true, tools: [...nonSubagent, subagentEntry] };
    }
    notes.push("dropped included_subagents because included_tools did not include subagent");
    return { ok: true, tools: nonSubagent };
  }

  if (subagentEntry) {
    return {
      ok: false,
      reason: `uses included_subagents without included_tools — migrate manually with an explicit tools list including ${subagentEntry}`,
    };
  }

  return { ok: true, tools: undefined };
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
  const ordered: Record<string, unknown> = {};
  for (const key of CANONICAL_KEY_ORDER) {
    if (key in frontmatter) {
      ordered[key] = frontmatter[key];
    }
  }
  for (const [key, value] of Object.entries(frontmatter)) {
    if (!(key in ordered)) {
      ordered[key] = value;
    }
  }

  const yamlBlock = stringifyYaml(ordered).trimEnd();
  const header = `---\n${yamlBlock}\n---`;
  const trimmedBody = body.replace(/^\r?\n/, "");
  if (trimmedBody.length === 0) {
    return `${header}\n`;
  }
  return `${header}\n\n${trimmedBody}${trimmedBody.endsWith("\n") ? "" : "\n"}`;
}

function validateMigratedContent(
  targetPath: string,
  serialized: string,
  source: SubagentSource,
): { readonly ok: true; readonly name: string } | { readonly ok: false; readonly reason: string } {
  let parsed: ReturnType<typeof parseTemplateFile>;
  try {
    parsed = parseTemplateFile(targetPath, serialized, source);
  } catch (error: unknown) {
    return {
      ok: false,
      reason: `migrated output failed YAML parse (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  if (parsed.kind !== "template") {
    return {
      ok: false,
      reason:
        parsed.kind === "outdated"
          ? `migrated output still contains deprecated keys (${parsed.keys.join(", ")})`
          : "migrated output failed template validation (check name and description)",
    };
  }
  return { ok: true, name: parsed.template.name };
}

async function indexExistingTemplateNames(
  outdated: readonly OutdatedSubagent[],
): Promise<Map<string, Map<string, string>>> {
  const result = new Map<string, Map<string, string>>();
  const seenDirs = new Map<string, SubagentSource>();
  for (const item of outdated) {
    if (!seenDirs.has(item.targetDir)) {
      seenDirs.set(item.targetDir, item.source);
    }
  }

  await Promise.all(
    Array.from(seenDirs.entries()).map(async ([dir, source]) => {
      const names = new Map<string, string>();
      const files = await readMarkdownFiles(dir);
      for (const file of files) {
        const filePath = join(dir, file);
        try {
          const content = await readFile(filePath, "utf-8");
          const parsed = parseTemplateFile(filePath, content, source);
          if (parsed.kind === "template") {
            names.set(parsed.template.name.toLowerCase(), filePath);
          }
        } catch {
          // Ignore unreadable or unparseable files in target dir.
        }
      }
      result.set(dir, names);
    }),
  );

  return result;
}

type WriteResult =
  | { readonly ok: true; readonly sourceDeleted: boolean; readonly notes: readonly string[] }
  | { readonly ok: false; readonly reason: string };

async function writeMigratedFile(
  sourcePath: string,
  targetPath: string,
  serialized: string,
  moved: boolean,
): Promise<WriteResult> {
  if (moved) {
    try {
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, serialized, { encoding: "utf-8", flag: "wx" });
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === "EEXIST") {
        return { ok: false, reason: `target already exists: ${targetPath}` };
      }
      return {
        ok: false,
        reason: `failed to write ${targetPath} (${error instanceof Error ? error.message : String(error)})`,
      };
    }

    try {
      await unlink(sourcePath);
      return { ok: true, sourceDeleted: true, notes: [] };
    } catch (error: unknown) {
      return {
        ok: true,
        sourceDeleted: false,
        notes: [
          `could not delete legacy source file (${error instanceof Error ? error.message : String(error)}) — both copies remain`,
        ],
      };
    }
  }

  const tmpPath = join(
    dirname(targetPath),
    `.migrate-${basename(targetPath)}-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await writeFile(tmpPath, serialized, { encoding: "utf-8", flag: "wx" });
    await rename(tmpPath, targetPath);
    return { ok: true, sourceDeleted: false, notes: [] };
  } catch (error: unknown) {
    await unlink(tmpPath).catch(() => {});
    return {
      ok: false,
      reason: `failed to update ${targetPath} (${error instanceof Error ? error.message : String(error)})`,
    };
  }
}

async function removeEmptyDirs(dirs: ReadonlySet<string>): Promise<string[]> {
  const removed: string[] = [];
  for (const dir of dirs) {
    try {
      const remaining = await readdir(dir);
      if (remaining.length === 0) {
        await rmdir(dir);
        removed.push(dir);
      }
    } catch {
      // Ignore cleanup errors for directories that no longer exist or cannot be removed.
    }
  }
  return removed;
}

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && "code" in value;
}
