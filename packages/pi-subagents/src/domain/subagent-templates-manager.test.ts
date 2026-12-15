import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SubagentTemplatesManager } from "./subagent-templates-manager.js";

async function loadManager(cwd: string) {
  const templatesManager = new SubagentTemplatesManager(cwd);
  await templatesManager.reload();
  return templatesManager;
}

async function load(cwd: string) {
  return (await loadManager(cwd)).listTemplates();
}

let globalAgentsDir = "";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...original, getAgentDir: () => globalAgentsDir };
});

beforeAll(async () => {
  globalAgentsDir = await mkdtemp(join(tmpdir(), "pi-sub-af-global-"));
  await mkdir(join(globalAgentsDir, "agents"), { recursive: true });
});

afterAll(async () => {
  await rm(globalAgentsDir, { recursive: true, force: true });
});

describe("SubagentTemplatesManager", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "pi-sub-af-"));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("returns empty array when neither global nor project dirs have agents", async () => {
    expect((await load(cwd)).length).toBe(0);
  });

  it("loads an agent from the global agents dir", async () => {
    const globalPath = join(globalAgentsDir, "agents", "my-agent.md");
    await writeFile(
      globalPath,
      [
        "---",
        "name: my-agent",
        "description: My global agent",
        "---",
        "",
        "You are a helpful assistant.",
      ].join("\n"),
      "utf-8",
    );

    const cfg = (await load(cwd)).find((t) => t.name === "my-agent")!;
    expect(cfg.description).toBe("My global agent");
    expect(cfg.instructions).toBe("You are a helpful assistant.");
    expect(cfg.source).toBe("global");

    await rm(globalPath, { force: true });
  });

  it("loads an agent from the project agents dir", async () => {
    await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
    await writeFile(
      join(cwd, ".pi", "agents", "proj-agent.md"),
      [
        "---",
        "name: proj-agent",
        "description: Project-specific agent",
        "---",
        "",
        "Focus on this project only.",
      ].join("\n"),
      "utf-8",
    );

    const cfg = (await load(cwd)).find((t) => t.name === "proj-agent")!;
    expect(cfg.source).toBe("project");
    expect(cfg.instructions).toBe("Focus on this project only.");
  });

  it("keys templates by frontmatter name rather than filename", async () => {
    await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
    await writeFile(
      join(cwd, ".pi", "agents", "different-filename.md"),
      ["---", "name: canonical-name", "description: Custom name", "---"].join("\n"),
      "utf-8",
    );

    const manager = await loadManager(cwd);
    expect(manager.getTemplate("canonical-name")?.name).toBe("canonical-name");
    expect(manager.getTemplate("different-filename")).toBeUndefined();
  });

  it("project agent overrides global agent with same frontmatter name even across different filenames", async () => {
    const globalPath = join(globalAgentsDir, "agents", "global-file.md");
    await writeFile(
      globalPath,
      ["---", "name: shared", "description: Global version", "---", "", "Global prompt."].join(
        "\n",
      ),
      "utf-8",
    );
    await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
    await writeFile(
      join(cwd, ".pi", "agents", "project-file.md"),
      ["---", "name: shared", "description: Project version", "---", "", "Project prompt."].join(
        "\n",
      ),
      "utf-8",
    );

    const cfg = (await load(cwd)).find((t) => t.name === "shared")!;
    expect(cfg.description).toBe("Project version");
    expect(cfg.source).toBe("project");

    await rm(globalPath, { force: true });
  });

  it("project agent overrides global agent case-insensitively without duplicates", async () => {
    const globalPath = join(globalAgentsDir, "agents", "global-explorer.md");
    await writeFile(
      globalPath,
      ["---", "name: Explorer", "description: Global Explorer", "---"].join("\n"),
      "utf-8",
    );
    await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
    await writeFile(
      join(cwd, ".pi", "agents", "project-explorer.md"),
      ["---", "name: explorer", "description: Project explorer", "---"].join("\n"),
      "utf-8",
    );

    const manager = await loadManager(cwd);
    const matching = manager.listTemplates().filter((t) => t.name.toLowerCase() === "explorer");
    expect(matching).toHaveLength(1);
    expect(manager.getTemplate("EXPLORER")?.source).toBe("project");
    expect(manager.getTemplate("EXPLORER")?.name).toBe("explorer");

    await rm(globalPath, { force: true });
  });

  it("skips directories whose names end in .md in both agents/ and legacy subagents/", async () => {
    await mkdir(join(cwd, ".pi", "agents", "docs.md"), { recursive: true });
    await mkdir(join(cwd, ".pi", "subagents", "nested.md"), { recursive: true });

    const manager = await loadManager(cwd);
    expect(manager.listTemplates()).toHaveLength(0);
    expect(manager.listOutdated()).toHaveLength(0);
  });

  it("updates project cwd when reload(cwd) is called with a different directory", async () => {
    const otherCwd = await mkdtemp(join(tmpdir(), "pi-sub-af-other-"));
    try {
      await mkdir(join(otherCwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(otherCwd, ".pi", "agents", "other.md"),
        ["---", "name: other-agent", "description: From other cwd", "---"].join("\n"),
        "utf-8",
      );

      const manager = new SubagentTemplatesManager(cwd);
      await manager.reload();
      expect(manager.getTemplate("other-agent")).toBeUndefined();

      await manager.reload(otherCwd);
      expect(manager.getTemplate("other-agent")?.source).toBe("project");
    } finally {
      await rm(otherCwd, { recursive: true, force: true });
    }
  });

  it("discards stale results when reloads overlap out of order", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "pi-sub-af-race-a-"));
    const dirB = await mkdtemp(join(tmpdir(), "pi-sub-af-race-b-"));
    try {
      await mkdir(join(dirA, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(dirA, ".pi", "agents", "old.md"),
        ["---", "name: old", "description: Old agent", "---"].join("\n"),
        "utf-8",
      );
      await mkdir(join(dirB, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(dirB, ".pi", "agents", "newer.md"),
        ["---", "name: newer", "description: Newer agent", "---"].join("\n"),
        "utf-8",
      );

      const manager = new SubagentTemplatesManager(dirA);
      const first = manager.reload(dirA);
      const second = manager.reload(dirB);
      await Promise.all([first, second]);

      expect(manager.listTemplates().map((t) => t.name)).toEqual(["newer"]);
    } finally {
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
    }
  });

  describe("validation", () => {
    it("skips files without name (e.g. README.md) and does not mark them outdated", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(join(cwd, ".pi", "agents", "README.md"), "# Agents documentation\n", "utf-8");
      await writeFile(
        join(cwd, ".pi", "agents", "no-name.md"),
        ["---", "description: Missing name", "---"].join("\n"),
        "utf-8",
      );

      const manager = await loadManager(cwd);
      expect(manager.listTemplates()).toHaveLength(0);
      expect(manager.listOutdated()).toHaveLength(0);
    });

    it("skips files without description or with empty description", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "no-desc.md"),
        ["---", "name: no-desc", "---"].join("\n"),
        "utf-8",
      );
      await writeFile(
        join(cwd, ".pi", "agents", "empty-desc.md"),
        ["---", "name: empty-desc", 'description: "   "', "---"].join("\n"),
        "utf-8",
      );

      const manager = await loadManager(cwd);
      expect(manager.listTemplates()).toHaveLength(0);
      expect(manager.listOutdated()).toHaveLength(0);
    });

    it("skips files with invalid names (leading dash, colon, >256 chars)", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "dash.md"),
        ["---", "name: -bad", "description: Leading dash", "---"].join("\n"),
        "utf-8",
      );
      await writeFile(
        join(cwd, ".pi", "agents", "colon.md"),
        ["---", "name: plugin:agent", "description: Has colon", "---"].join("\n"),
        "utf-8",
      );
      await writeFile(
        join(cwd, ".pi", "agents", "too-long.md"),
        ["---", `name: ${"a".repeat(257)}`, "description: Too long", "---"].join("\n"),
        "utf-8",
      );

      const manager = await loadManager(cwd);
      expect(manager.listTemplates()).toHaveLength(0);
    });

    it("skips files with malformed YAML frontmatter", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "broken.md"),
        ["---", "name: [unclosed", "description: Broken", "---"].join("\n"),
        "utf-8",
      );

      expect(await load(cwd)).toHaveLength(0);
    });
  });

  describe("frontmatter fields", () => {
    it("parses optional fields: model, effort, maxTurns, graceTurns, tools, disallowedTools, skills", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "full.md"),
        [
          "---",
          "name: full",
          "description: Full agent",
          "model: anthropic/claude-haiku-4-5",
          "effort: max",
          "maxTurns: 10",
          "graceTurns: 3",
          "tools: edit, write",
          "disallowedTools: bash, web_search",
          "skills: tdd, codebase-design",
          "---",
          "",
          "Specialized prompt.",
        ].join("\n"),
        "utf-8",
      );

      const cfg = (await load(cwd)).find((t) => t.name === "full")!;
      expect(cfg.model).toBe("anthropic/claude-haiku-4-5");
      expect(cfg.effort).toBe("max");
      expect(cfg.maxTurns).toBe(10);
      expect(cfg.graceTurns).toBe(3);
      expect(cfg.tools).toEqual({
        kind: "allowlist",
        tools: ["edit", "write"],
        subagents: { kind: "none" },
      });
      expect(cfg.disallowedTools).toEqual(["bash", "web_search"]);
      expect(cfg.skills).toEqual(["tdd", "codebase-design"]);
    });

    it("treats model: inherit as undefined", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "inherit.md"),
        ["---", "name: inherit-model", "description: Inherits model", "model: inherit", "---"].join(
          "\n",
        ),
        "utf-8",
      );

      const cfg = (await load(cwd)).find((t) => t.name === "inherit-model")!;
      expect(cfg.model).toBeUndefined();
    });

    it("accepts pi effort extensions off and minimal", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "off.md"),
        ["---", "name: off-agent", "description: No thinking", "effort: off", "---"].join("\n"),
        "utf-8",
      );
      await writeFile(
        join(cwd, ".pi", "agents", "min.md"),
        ["---", "name: min-agent", "description: Minimal thinking", "effort: minimal", "---"].join(
          "\n",
        ),
        "utf-8",
      );

      const templates = await load(cwd);
      expect(templates.find((t) => t.name === "off-agent")?.effort).toBe("off");
      expect(templates.find((t) => t.name === "min-agent")?.effort).toBe("minimal");
    });

    it("parses subagent(a, b) inside CSV and YAML array tools", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "orch-csv.md"),
        [
          "---",
          "name: orch-csv",
          "description: CSV orchestrator",
          "tools: read, subagent(explorer, reviewer), bash",
          "---",
        ].join("\n"),
        "utf-8",
      );
      await writeFile(
        join(cwd, ".pi", "agents", "orch-yaml.md"),
        [
          "---",
          "name: orch-yaml",
          "description: YAML orchestrator",
          "tools:",
          "  - read",
          "  - subagent(explorer)",
          "  - subagent(reviewer)",
          "---",
        ].join("\n"),
        "utf-8",
      );

      const templates = await load(cwd);
      const csv = templates.find((t) => t.name === "orch-csv")!;
      expect(csv.tools).toEqual({
        kind: "allowlist",
        tools: ["read", "bash"],
        subagents: { kind: "only", names: ["explorer", "reviewer"] },
      });

      const yaml = templates.find((t) => t.name === "orch-yaml")!;
      expect(yaml.tools).toEqual({
        kind: "allowlist",
        tools: ["read"],
        subagents: { kind: "only", names: ["explorer", "reviewer"] },
      });
    });

    it("parses bare subagent in tools as allowing all enabled subagents", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "all-sub.md"),
        [
          "---",
          "name: all-sub",
          "description: Spawns anything",
          "tools: read, subagent, subagent(explorer)",
          "---",
        ].join("\n"),
        "utf-8",
      );

      const cfg = (await load(cwd)).find((t) => t.name === "all-sub")!;
      expect(cfg.tools).toEqual({
        kind: "allowlist",
        tools: ["read"],
        subagents: { kind: "all" },
      });
    });

    it("ignores empty subagent() specifier", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "empty-sub.md"),
        [
          "---",
          "name: empty-sub",
          "description: Empty parens",
          "tools: read, subagent()",
          "---",
        ].join("\n"),
        "utf-8",
      );

      const cfg = (await load(cwd)).find((t) => t.name === "empty-sub")!;
      expect(cfg.tools).toEqual({
        kind: "allowlist",
        tools: ["read"],
        subagents: { kind: "none" },
      });
    });

    it("strips specifiers from disallowedTools entries", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "deny-spec.md"),
        [
          "---",
          "name: deny-spec",
          "description: Denies with specifiers",
          "disallowedTools: bash(git push *), subagent(explorer)",
          "---",
        ].join("\n"),
        "utf-8",
      );

      const cfg = (await load(cwd)).find((t) => t.name === "deny-spec")!;
      expect(cfg.disallowedTools).toEqual(["bash", "subagent"]);
    });

    it("distinguishes explicit empty tools: [] and skills: [] from omitted fields", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "empty-arr.md"),
        [
          "---",
          "name: empty-arr",
          "description: Zero tools and skills",
          "tools: []",
          "skills: []",
          "---",
        ].join("\n"),
        "utf-8",
      );
      await writeFile(
        join(cwd, ".pi", "agents", "omitted.md"),
        ["---", "name: omitted", "description: Inherit all", "---"].join("\n"),
        "utf-8",
      );

      const templates = await load(cwd);
      const empty = templates.find((t) => t.name === "empty-arr")!;
      expect(empty.tools).toEqual({ kind: "allowlist", tools: [], subagents: { kind: "none" } });
      expect(empty.skills).toEqual([]);

      const omitted = templates.find((t) => t.name === "omitted")!;
      expect(omitted.tools).toEqual({ kind: "inherit" });
      expect(omitted.skills).toBeUndefined();
    });

    it("parses YAML block and flow arrays for tools and skills", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "yaml-arrays.md"),
        [
          "---",
          "name: yaml-arrays",
          "description: Arrays",
          "tools: [edit, write, bash]",
          "skills:",
          "  - tdd",
          "  - refactoring",
          "---",
        ].join("\n"),
        "utf-8",
      );

      const cfg = (await load(cwd)).find((t) => t.name === "yaml-arrays")!;
      expect(cfg.tools).toEqual({
        kind: "allowlist",
        tools: ["edit", "write", "bash"],
        subagents: { kind: "none" },
      });
      expect(cfg.skills).toEqual(["tdd", "refactoring"]);
    });

    it("defaults enabled to true and respects enabled: false", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "enabled.md"),
        ["---", "name: enabled-agent", "description: Enabled", "---"].join("\n"),
        "utf-8",
      );
      await writeFile(
        join(cwd, ".pi", "agents", "disabled.md"),
        ["---", "name: disabled-agent", "description: Disabled", "enabled: false", "---"].join(
          "\n",
        ),
        "utf-8",
      );

      const templates = await load(cwd);
      expect(templates.find((t) => t.name === "enabled-agent")!.enabled).toBe(true);
      expect(templates.find((t) => t.name === "disabled-agent")!.enabled).toBe(false);
    });

    it("parses quoted maxTurns and graceTurns strings as integers", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "quoted.md"),
        [
          "---",
          "name: quoted",
          "description: Quoted ints",
          'maxTurns: "10"',
          'graceTurns: "2"',
          "---",
        ].join("\n"),
        "utf-8",
      );

      const cfg = (await load(cwd)).find((t) => t.name === "quoted")!;
      expect(cfg.maxTurns).toBe(10);
      expect(cfg.graceTurns).toBe(2);
    });

    it("silently ignores unrecognized Claude Code frontmatter fields", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "claude-extras.md"),
        [
          "---",
          "name: claude-extras",
          "description: Has extra Claude fields",
          "permissionMode: plan",
          "color: blue",
          "isolation: worktree",
          "background: true",
          "memory: project",
          "---",
        ].join("\n"),
        "utf-8",
      );

      const manager = await loadManager(cwd);
      expect(manager.getTemplate("claude-extras")?.name).toBe("claude-extras");
      expect(manager.listOutdated()).toHaveLength(0);
    });

    it("matches enabled templates case-insensitively", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "agents", "explorer.md"),
        ["---", "name: Explorer", "description: Explores", "---"].join("\n"),
        "utf-8",
      );

      const manager = await loadManager(cwd);
      manager.setEnabledTemplates(["explorer"]);
      expect(manager.getTemplate("explorer")?.name).toBe("Explorer");
      expect(manager.listEnabledTemplates().map((t) => t.name)).toEqual(["Explorer"]);
    });
  });

  describe("outdated detection", () => {
    it("detects markdown files in legacy global and project subagents/ dirs", async () => {
      await mkdir(join(globalAgentsDir, "subagents"), { recursive: true });
      const legacyGlobal = join(globalAgentsDir, "subagents", "old-global.md");
      await writeFile(legacyGlobal, "---\ndescription: Old global\n---\n", "utf-8");

      await mkdir(join(cwd, ".pi", "subagents"), { recursive: true });
      const legacyProject = join(cwd, ".pi", "subagents", "old-project.md");
      await writeFile(legacyProject, "---\ndescription: Old project\n---\n", "utf-8");

      const manager = await loadManager(cwd);
      expect(manager.listTemplates()).toHaveLength(0);
      expect(manager.listOutdated()).toEqual([
        {
          filePath: legacyGlobal,
          targetDir: join(globalAgentsDir, "agents"),
          source: "global",
          reason: { kind: "legacy_directory" },
        },
        {
          filePath: legacyProject,
          targetDir: join(cwd, ".pi", "agents"),
          source: "project",
          reason: { kind: "legacy_directory" },
        },
      ]);

      await rm(join(globalAgentsDir, "subagents"), { recursive: true, force: true });
    });

    it("skips and flags files in agents/ that contain legacy snake_case keys", async () => {
      await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
      const legacyFile = join(cwd, ".pi", "agents", "old-format.md");
      await writeFile(
        legacyFile,
        [
          "---",
          "name: old-format",
          "description: Still uses snake_case",
          "included_tools: read",
          "max_turns: 10",
          "---",
        ].join("\n"),
        "utf-8",
      );

      const manager = await loadManager(cwd);
      expect(manager.listTemplates()).toHaveLength(0);
      expect(manager.listOutdated()).toEqual([
        {
          filePath: legacyFile,
          targetDir: join(cwd, ".pi", "agents"),
          source: "project",
          reason: { kind: "legacy_keys", keys: ["included_tools", "max_turns"] },
        },
      ]);
    });
  });
});
