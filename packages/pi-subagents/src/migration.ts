import type { OutdatedSubagent } from "./domain/subagent-templates-manager.js";

export const MIGRATE_COMMAND_NAME = "migrate-pi-subagents";

export function formatOutdatedWarning(outdated: readonly OutdatedSubagent[]): string {
  const count = outdated.length;
  const noun = count === 1 ? "file" : "files";
  return `Found ${count} outdated subagent ${noun}. Run /${MIGRATE_COMMAND_NAME} to migrate them to the new agents/ format.`;
}

export function buildMigrationPrompt(outdated: readonly OutdatedSubagent[]): string {
  const fileLines = outdated.map((item) => {
    if (item.reason.kind === "legacy_directory") {
      return `- ${item.filePath} (legacy subagents/ directory -> move to ${item.targetDir})`;
    }
    return `- ${item.filePath} (deprecated frontmatter keys: ${item.reason.keys.join(", ")})`;
  });

  return [
    "Migrate the following outdated pi-subagents definition files to the new agents/ format:",
    "",
    ...fileLines,
    "",
    "New format rules:",
    "- Frontmatter fields (camelCase):",
    "  - `name` (required): unique identifier, max 256 chars, no `:` and cannot start with `-`. Derive from filename if missing.",
    "  - `description` (required): non-empty string explaining when to delegate. Infer concisely from body if missing.",
    "  - `tools` (optional, replaces `included_tools` and `included_subagents`): YAML array or CSV of pi tool names. Omit to inherit all parent tools except `subagent`. Use `subagent(a, b)` inside `tools` to allow specific nested subagents, or bare `subagent` for all enabled subagents.",
    "  - `disallowedTools` (optional): YAML array or CSV of tools to deny.",
    "  - `skills` (optional, replaces `included_skills`): YAML array or CSV of skill names.",
    "  - `model` (optional): model key/id or `inherit` (omit to inherit parent model).",
    "  - `effort` (optional, replaces `thinking`): `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Omit to inherit parent session effort.",
    "  - `maxTurns` (optional, replaces `max_turns`): non-negative integer.",
    "  - `graceTurns` (optional, replaces `grace_turns`): non-negative integer.",
    "  - `enabled` (optional): boolean (default `true`).",
    "- Preserve effective behavior when migrating:",
    "  - If a legacy file had `included_tools: none`, `included_tools: []`, `included_skills: none`, or `included_skills: []`, omit `tools` / `skills` instead of copying `none` or `[]` (legacy treated both as inherit-all; in the new format `[]` means zero tools/skills and `tools: none` causes a spawn error).",
    "  - If a legacy file had `included_subagents` without `included_tools`, list the tools it needs alongside `subagent(...)` because `tools` is a whitelist.",
    "",
    "Steps:",
    "1. Read each listed file.",
    "2. Move files from legacy `subagents/` directories to the target `agents/` directory listed above.",
    "3. Rewrite each file's frontmatter to the new format and keep its markdown body unchanged.",
    "4. Remove any legacy `subagents/` directory once it is empty.",
    "5. Ask the user only if something is ambiguous (such as a target filename collision in `agents/`).",
    "6. Summarize all moved and updated files when finished.",
  ].join("\n");
}
