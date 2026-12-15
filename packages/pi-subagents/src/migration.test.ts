import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubagentTemplatesManager } from "./domain/subagent-templates-manager.js";
import {
  formatMigrationConfirmMessage,
  formatMigrationSummary,
  migrateOutdatedSubagents,
} from "./migration.js";

let fakeAgentDir = "";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...original, getAgentDir: () => fakeAgentDir };
});

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("migrateOutdatedSubagents", () => {
  let cwd = "";

  beforeEach(async () => {
    fakeAgentDir = await mkdtemp(join(tmpdir(), "pi-sub-mig-global-"));
    cwd = await mkdtemp(join(tmpdir(), "pi-sub-mig-cwd-"));
  });

  afterEach(async () => {
    await rm(fakeAgentDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  it("moves legacy subagents/ files to agents/, converts fields, preserves body, and removes empty dir", async () => {
    const legacyDir = join(cwd, ".pi", "subagents");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, "coder.md"),
      [
        "---",
        'description: "Writes clean code: fast & safe"',
        "model: anthropic/claude-opus-4-5",
        "thinking: high",
        "max_turns: 25",
        "grace_turns: 3",
        "included_tools: read, edit, write, bash, subagent",
        "included_skills: tdd, codebase-design",
        "included_subagents: explorer, reviewer",
        "enabled: true",
        "---",
        "",
        "You are a specialist engineer.",
        "",
        "Follow project conventions.",
      ].join("\n"),
      "utf-8",
    );

    const manager = new SubagentTemplatesManager(cwd);
    await manager.reload();
    const outdated = manager.listOutdated();
    expect(outdated).toHaveLength(1);

    const report = await migrateOutdatedSubagents(outdated);

    expect(report.skipped).toEqual([]);
    expect(report.migrated).toHaveLength(1);
    expect(report.removedDirs).toEqual([legacyDir]);
    expect(await exists(legacyDir)).toBe(false);

    const targetPath = join(cwd, ".pi", "agents", "coder.md");
    expect(await exists(targetPath)).toBe(true);
    const bodyText = await readFile(targetPath, "utf-8");
    expect(bodyText).toContain("You are a specialist engineer.\n\nFollow project conventions.\n");

    await manager.reload();
    expect(manager.listOutdated()).toEqual([]);
    const template = manager.getTemplate("coder")!;
    expect(template.name).toBe("coder");
    expect(template.description).toBe("Writes clean code: fast & safe");
    expect(template.model).toBe("anthropic/claude-opus-4-5");
    expect(template.effort).toBe("high");
    expect(template.maxTurns).toBe(25);
    expect(template.graceTurns).toBe(3);
    expect(template.skills).toEqual(["tdd", "codebase-design"]);
    expect(template.tools).toEqual({
      kind: "allowlist",
      tools: ["read", "edit", "write", "bash"],
      subagents: { kind: "only", names: ["explorer", "reviewer"] },
    });
  });

  it("round-trips tricky YAML values like hex-like names, .inf, and colon keys via yaml.stringify", async () => {
    const legacyDir = join(cwd, ".pi", "subagents");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, "0x10.md"),
      [
        "---",
        'name: "0x10"',
        'description: ".inf"',
        '"x: y": z',
        "thinking: low",
        "---",
        "",
        "Body.",
      ].join("\n"),
      "utf-8",
    );

    const manager = new SubagentTemplatesManager(cwd);
    await manager.reload();
    const report = await migrateOutdatedSubagents(manager.listOutdated());
    expect(report.skipped).toEqual([]);
    expect(report.migrated).toHaveLength(1);

    const migratedRaw = await readFile(join(cwd, ".pi", "agents", "0x10.md"), "utf-8");
    const parsed = parseFrontmatter(migratedRaw);
    expect(parsed.frontmatter.name).toBe("0x10");
    expect(parsed.frontmatter.description).toBe(".inf");
    expect(parsed.frontmatter["x: y"]).toBe("z");

    await manager.reload();
    expect(manager.getTemplate("0x10")?.description).toBe(".inf");
  });

  it("strips subagent from included_tools when included_subagents was absent (no silent broadening)", async () => {
    const legacyDir = join(cwd, ".pi", "subagents");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, "no-spawn.md"),
      ["---", "description: Cannot spawn", "included_tools: read, subagent", "---"].join("\n"),
      "utf-8",
    );

    const manager = new SubagentTemplatesManager(cwd);
    await manager.reload();
    await migrateOutdatedSubagents(manager.listOutdated());

    await manager.reload();
    expect(manager.getTemplate("no-spawn")?.tools).toEqual({
      kind: "allowlist",
      tools: ["read"],
      subagents: { kind: "none" },
    });
  });

  it("does not grant spawning when included_subagents was set but included_tools excluded subagent", async () => {
    const legacyDir = join(cwd, ".pi", "subagents");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, "blocked-spawn.md"),
      [
        "---",
        "description: Tool list lacked subagent",
        "included_tools: read",
        "included_subagents: explorer",
        "---",
      ].join("\n"),
      "utf-8",
    );

    const manager = new SubagentTemplatesManager(cwd);
    await manager.reload();
    const report = await migrateOutdatedSubagents(manager.listOutdated());

    expect(report.migrated[0]?.notes[0]).toContain("dropped included_subagents");
    await manager.reload();
    expect(manager.getTemplate("blocked-spawn")?.tools).toEqual({
      kind: "allowlist",
      tools: ["read"],
      subagents: { kind: "none" },
    });
  });

  it("skips ambiguous included_subagents without included_tools with manual migration note", async () => {
    const legacyDir = join(cwd, ".pi", "subagents");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, "orchestrator.md"),
      ["---", "description: Coordinates agents", "included_subagents: explorer", "---"].join("\n"),
      "utf-8",
    );

    const manager = new SubagentTemplatesManager(cwd);
    await manager.reload();
    const report = await migrateOutdatedSubagents(manager.listOutdated());

    expect(report.migrated).toHaveLength(0);
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0]?.reason).toContain("migrate manually");
    expect(await exists(join(legacyDir, "orchestrator.md"))).toBe(true);
  });

  it("does not false-match tool names starting with subagent- in mixed-format files", async () => {
    const agentsDir = join(cwd, ".pi", "agents");
    await mkdir(agentsDir, { recursive: true });
    await writeFile(
      join(agentsDir, "mixed.md"),
      [
        "---",
        "name: mixed",
        "description: Mixed keys",
        "tools: [read, subagent-inspect]",
        "included_subagents: explorer",
        "---",
      ].join("\n"),
      "utf-8",
    );

    const manager = new SubagentTemplatesManager(cwd);
    await manager.reload();
    const report = await migrateOutdatedSubagents(manager.listOutdated());

    expect(report.migrated[0]?.notes[0]).toContain("dropped included_subagents");
    await manager.reload();
    expect(manager.getTemplate("mixed")?.tools).toEqual({
      kind: "allowlist",
      tools: ["read", "subagent-inspect"],
      subagents: { kind: "none" },
    });
  });

  it("omits tools and skills when legacy values were 'none' or empty []", async () => {
    const legacyDir = join(cwd, ".pi", "subagents");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, "helper.md"),
      [
        "---",
        "description: General helper",
        "included_tools: none",
        "included_skills: []",
        "---",
        "",
        "Help out.",
      ].join("\n"),
      "utf-8",
    );

    const manager = new SubagentTemplatesManager(cwd);
    await manager.reload();
    await migrateOutdatedSubagents(manager.listOutdated());

    await manager.reload();
    const template = manager.getTemplate("helper")!;
    expect(template.tools).toEqual({ kind: "inherit" });
    expect(template.skills).toBeUndefined();
  });

  it("defaults missing description to filename and records review note", async () => {
    const legacyDir = join(cwd, ".pi", "subagents");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, "plain.md"), "---\n---\nBody text.\n", "utf-8");

    const manager = new SubagentTemplatesManager(cwd);
    await manager.reload();
    const report = await migrateOutdatedSubagents(manager.listOutdated());

    expect(report.migrated[0]?.notes).toContain("defaulted missing description to agent name");

    await manager.reload();
    const template = manager.getTemplate("plain")!;
    expect(template.name).toBe("plain");
    expect(template.description).toBe("plain");
  });

  it("updates deprecated frontmatter keys in place inside agents/", async () => {
    const agentsDir = join(cwd, ".pi", "agents");
    await mkdir(agentsDir, { recursive: true });
    const filePath = join(agentsDir, "reviewer.md");
    await writeFile(
      filePath,
      [
        "---",
        "name: reviewer",
        "description: Reviews PRs",
        "included_tools: read",
        "max_turns: 8",
        "color: blue",
        "---",
        "",
        "Review carefully.",
      ].join("\n"),
      "utf-8",
    );

    const manager = new SubagentTemplatesManager(cwd);
    await manager.reload();
    const report = await migrateOutdatedSubagents(manager.listOutdated());

    expect(report.migrated).toHaveLength(1);
    expect(report.migrated[0]?.moved).toBe(false);
    expect(report.removedDirs).toEqual([]);

    const updated = await readFile(filePath, "utf-8");
    expect(updated).toContain("color: blue");
    expect(updated).not.toContain("included_tools");

    await manager.reload();
    expect(manager.listOutdated()).toEqual([]);
    expect(manager.getTemplate("reviewer")?.maxTurns).toBe(8);
    expect(manager.getTemplate("reviewer")?.tools).toEqual({
      kind: "allowlist",
      tools: ["read"],
      subagents: { kind: "none" },
    });
  });

  it("skips moving when a target file or dangling symlink already exists in agents/", async () => {
    const legacyDir = join(cwd, ".pi", "subagents");
    const agentsDir = join(cwd, ".pi", "agents");
    const outsideTarget = join(cwd, "outside.md");
    await mkdir(legacyDir, { recursive: true });
    await mkdir(agentsDir, { recursive: true });
    await writeFile(
      join(legacyDir, "shared.md"),
      "---\ndescription: Old version\n---\nOld.\n",
      "utf-8",
    );
    await writeFile(
      join(agentsDir, "shared.md"),
      "---\nname: shared\ndescription: New version\n---\nNew.\n",
      "utf-8",
    );
    await writeFile(
      join(legacyDir, "linked.md"),
      "---\ndescription: Should not write through symlink\n---\nBody.\n",
      "utf-8",
    );
    await symlink(outsideTarget, join(agentsDir, "linked.md"));

    const manager = new SubagentTemplatesManager(cwd);
    await manager.reload();
    const report = await migrateOutdatedSubagents(manager.listOutdated());

    expect(report.migrated).toHaveLength(0);
    expect(report.skipped).toHaveLength(2);
    expect(await exists(outsideTarget)).toBe(false);
    expect(await readFile(join(agentsDir, "shared.md"), "utf-8")).toContain("New version");
  });

  it("skips moving when another file in the same scope already declares the same name case-insensitively", async () => {
    const legacyDir = join(cwd, ".pi", "subagents");
    const agentsDir = join(cwd, ".pi", "agents");
    await mkdir(legacyDir, { recursive: true });
    await mkdir(agentsDir, { recursive: true });
    await writeFile(
      join(agentsDir, "a-existing.md"),
      "---\nname: Shared\ndescription: Existing agent\n---\nKeep me.\n",
      "utf-8",
    );
    await writeFile(
      join(legacyDir, "z-legacy.md"),
      "---\nname: shared\ndescription: Conflicting legacy\n---\nOld.\n",
      "utf-8",
    );

    const manager = new SubagentTemplatesManager(cwd);
    await manager.reload();
    const report = await migrateOutdatedSubagents(manager.listOutdated());

    expect(report.migrated).toHaveLength(0);
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0]?.reason).toContain(
      "conflicts with existing template in a-existing.md",
    );
    expect(await exists(join(agentsDir, "z-legacy.md"))).toBe(false);
  });

  it("continues migrating remaining files when one file fails to write", async () => {
    const legacyDir = join(cwd, ".pi", "subagents");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, "good.md"),
      "---\ndescription: Valid agent\n---\nGood.\n",
      "utf-8",
    );

    const report = await migrateOutdatedSubagents([
      {
        filePath: join(legacyDir, "missing.md"),
        targetDir: join(cwd, ".pi", "agents"),
        source: "project",
        reason: { kind: "legacy_directory" },
      },
      {
        filePath: join(legacyDir, "good.md"),
        targetDir: join(cwd, ".pi", "agents"),
        source: "project",
        reason: { kind: "legacy_directory" },
      },
    ]);

    expect(report.skipped).toHaveLength(1);
    expect(report.migrated).toHaveLength(1);
    expect(await exists(join(cwd, ".pi", "agents", "good.md"))).toBe(true);
  });

  it("formats confirmation message and migration summary clearly", () => {
    const confirmMsg = formatMigrationConfirmMessage([
      {
        filePath: "/repo/.pi/subagents/a.md",
        targetDir: "/repo/.pi/agents",
        source: "project",
        reason: { kind: "legacy_directory" },
      },
      {
        filePath: "/repo/.pi/agents/b.md",
        targetDir: "/repo/.pi/agents",
        source: "project",
        reason: { kind: "legacy_keys", keys: ["thinking"] },
      },
    ]);
    expect(confirmMsg).toContain("/repo/.pi/subagents/a.md -> /repo/.pi/agents/a.md");
    expect(confirmMsg).toContain("/repo/.pi/agents/b.md (thinking)");

    const summary = formatMigrationSummary({
      migrated: [
        {
          sourcePath: "/repo/.pi/subagents/a.md",
          targetPath: "/repo/.pi/agents/a.md",
          moved: true,
          notes: ["defaulted missing description to agent name"],
        },
      ],
      skipped: [{ filePath: "/repo/.pi/subagents/c.md", reason: "target already exists" }],
      removedDirs: [],
    });
    expect(summary).toContain("Migrated 1 subagent file.");
    expect(summary).toContain("Skipped 1: c.md (target already exists).");
    expect(summary).toContain("a.md: defaulted missing description to agent name");
  });
});
