import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAgentConfig, makeAgentTemplate } from "../test-helpers.js";
import { normalizeSubagentConfig } from "./subagent-config.js";
import { SubagentResourceLoader } from "./subagent-resource-loader.js";

let fakeAgentDir = "";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...original, getAgentDir: () => fakeAgentDir };
});

async function createSkill(baseDir: string, name: string, description: string): Promise<void> {
  const skillDir = join(baseDir, ".agents", "skills", name);
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\nInstructions for ${name}.\n`,
    "utf-8",
  );
}

describe("SubagentResourceLoader skills filtering", () => {
  let cwd = "";

  beforeEach(async () => {
    fakeAgentDir = await mkdtemp(join(tmpdir(), "pi-sub-rl-agent-"));
    cwd = await mkdtemp(join(tmpdir(), "pi-sub-rl-cwd-"));
    await createSkill(cwd, "test-skill-alpha", "Alpha test skill");
    await createSkill(cwd, "test-skill-beta", "Beta test skill");
  });

  afterEach(async () => {
    await rm(fakeAgentDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  it("inherits all workspace skills when template skills is undefined", async () => {
    const config = makeAgentConfig({ template: makeAgentTemplate({ skills: undefined }) });
    const loader = new SubagentResourceLoader(cwd, config);
    await loader.reload();

    const names = loader.getSkills().skills.map((s) => s.name);
    expect(names).toContain("test-skill-alpha");
    expect(names).toContain("test-skill-beta");
  });

  it("exposes zero skills when template skills is explicitly empty []", async () => {
    const config = makeAgentConfig({ template: makeAgentTemplate({ skills: [] }) });
    const loader = new SubagentResourceLoader(cwd, config);
    await loader.reload();

    expect(loader.getSkills().skills).toEqual([]);
  });

  it("filters skills case-insensitively when template skills is non-empty", async () => {
    const config = makeAgentConfig({
      template: makeAgentTemplate({ skills: ["TEST-SKILL-ALPHA"] }),
    });
    const loader = new SubagentResourceLoader(cwd, config);
    await loader.reload();

    expect(loader.getSkills().skills.map((s) => s.name)).toEqual(["test-skill-alpha"]);
  });

  it("preserves legacy includedSkills after normalizeSubagentConfig", async () => {
    const historicalRaw = {
      model: undefined,
      thinkingLevel: "high",
      graceTurns: 5,
      includedTools: ["read"],
      includedSubagents: ["explorer"],
      template: {
        name: "legacy",
        description: "Pre-change persisted agent",
        instructions: "Work carefully.",
        source: "project",
        includedTools: ["read"],
        includedSkills: ["test-skill-alpha"],
        includedSubagents: ["explorer"],
        thinkingLevel: "high",
        maxTurns: 10,
        graceTurns: 5,
        model: undefined,
        enabled: true,
        filePath: undefined,
      },
    };

    const normalized = normalizeSubagentConfig(historicalRaw)!;
    expect(normalized.depth).toBe(1);
    expect(normalized.template.skills).toEqual(["test-skill-alpha"]);
    expect(normalized.template.effort).toBe("high");
    expect(normalized.template.tools).toEqual({
      kind: "allowlist",
      tools: ["read"],
      subagents: { kind: "only", names: ["explorer"] },
    });

    const loader = new SubagentResourceLoader(cwd, normalized);
    await loader.reload();
    expect(loader.getSkills().skills.map((s) => s.name)).toEqual(["test-skill-alpha"]);
  });
});
