import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  initTheme,
  SessionManager,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, sliceByColumn, TuiMainScreen } from "@earendil-works/pi-tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUBAGENT_INIT_ENTRY_TYPE } from "../constants.js";
import { SubagentInstancesManager } from "../domain/subagent-instances-manager.js";
import { SubagentTemplatesManager } from "../domain/subagent-templates-manager.js";
import { ScriptedSessionBuilder } from "../test-helpers/scripted-session-builder.js";
import {
  makeAgentConfig,
  makeAgentTemplate,
  makeDone,
  makeRunning,
  mockTheme,
} from "../test-helpers.js";
import { createSubagentTool } from "./subagent-tool.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...original,
    createAgentSession: vi.fn(),
    SessionManager: {
      create: vi.fn().mockReturnValue({ appendCustomEntry: vi.fn() }),
      open: vi.fn().mockReturnValue({ appendCustomEntry: vi.fn() }),
    },
    SettingsManager: { create: vi.fn().mockReturnValue({}) },
  };
});

const providerError = "No API key found for google.";

function makeContext(branch: SessionEntry[] = []): ExtensionToolContext {
  return {
    cwd: "/tmp",
    model: undefined,
    modelRegistry: { getAvailable: vi.fn().mockReturnValue([]) },
    sessionManager: {
      getBranch: vi.fn().mockReturnValue(branch),
      getEntries: vi.fn().mockReturnValue(branch),
    },
    ui: {
      theme: { fg: vi.fn((_color, text: string) => text) },
      setWorkingIndicator: vi.fn(),
      setWorkingMessage: vi.fn(),
    },
  } as unknown as ExtensionToolContext;
}

async function makeFailedManager(ctx: ExtensionContext): Promise<SubagentInstancesManager> {
  const manager = new SubagentInstancesManager(1);
  const session = new ScriptedSessionBuilder().providerError(providerError).build();
  vi.mocked(createAgentSession).mockResolvedValue({ session } as never);

  await manager.spawn({
    id: "1",
    ctx,
    template: makeAgentTemplate({ name: "developer" }),
    prompt: "first task",
    description: "First task",
    availableTools: [],
    signal: undefined,
    onUpdate: () => {},
  });

  return manager;
}

describe("subagent tool", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("follows up on a subagent persisted in the resumed session branch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-subagents-test-"));
    tempDirs.push(dir);
    const sessionFile = join(dir, "subagent-1.jsonl");
    writeFileSync(sessionFile, '{"type":"session","version":3,"id":"s1","cwd":"/tmp"}\n');

    const persistedEntry = {
      type: "message",
      id: "e1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "subagent",
        content: [{ type: "text", text: 'Subagent "developer" with id 1 completed.' }],
        isError: false,
        timestamp: 1000,
        details: {
          status: "done",
          result: { status: "completed", message: "initial answer", steered: false },
          id: "1",
          prompt: "initial task",
          description: "Initial task",
          config: makeAgentConfig({
            template: makeAgentTemplate({ name: "developer" }),
            includedTools: ["read", "bash"],
          }),
          sessionFile,
          startedAt: 100,
          doneAt: 200,
          duration: 100,
          turns: 1,
          usage: undefined,
          cost: 0.01,
        },
      },
    } as unknown as SessionEntry;

    const reopenedSession = Object.assign(
      new ScriptedSessionBuilder().complete("resumed answer").build(),
      { sessionFile },
    );
    const openedSessionManager = { appendCustomEntry: vi.fn() };
    vi.mocked(SessionManager.open).mockReturnValue(openedSessionManager as never);
    vi.mocked(createAgentSession).mockResolvedValue({ session: reopenedSession } as never);

    const ctx = makeContext([persistedEntry]);
    const instanceManager = new SubagentInstancesManager(1);
    instanceManager.restore(ctx.sessionManager.getBranch());
    const tool = createSubagentTool({
      pi: {
        getActiveTools: vi.fn().mockReturnValue(["read", "bash"]),
        getThinkingLevel: vi.fn().mockReturnValue("medium"),
      } as unknown as ExtensionAPI,
      instanceManager,
      templatesManager: new SubagentTemplatesManager(ctx.cwd),
    });

    const result = await tool.execute(
      "tc-2",
      {
        id: "1",
        name: "developer",
        description: "Continue task",
        prompt: "follow-up task",
      },
      undefined,
      undefined,
      ctx,
    );

    expect(SessionManager.open).toHaveBeenCalledWith(sessionFile, expect.any(String));
    expect(openedSessionManager.appendCustomEntry).not.toHaveBeenCalled();
    expect(result.content).toEqual([
      { type: "text", text: 'Subagent "developer" with id 1 completed.' },
      { type: "text", text: "resumed answer" },
    ]);
    expect(result.details).toMatchObject({
      status: "done",
      id: "1",
      sessionFile,
      prompt: "follow-up task",
      description: "Continue task",
    });
  });

  it("forwards parent thinking level and nesting depth on spawn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-subagents-depth-"));
    tempDirs.push(dir);
    const parentEntry = {
      type: "custom",
      customType: SUBAGENT_INIT_ENTRY_TYPE,
      data: {
        config: makeAgentConfig({ depth: 2 }),
      },
    } as unknown as SessionEntry;
    const ctx = makeContext([parentEntry]);
    const session = new ScriptedSessionBuilder().complete("done").build();
    vi.mocked(createAgentSession).mockResolvedValue({ session } as never);

    const templatesManager = new SubagentTemplatesManager(dir);
    const template = makeAgentTemplate({
      name: "worker",
      tools: { kind: "allowlist", tools: ["read"], subagents: { kind: "all" } },
      effort: undefined,
    });
    vi.spyOn(templatesManager, "getTemplate").mockReturnValue(template);

    const tool = createSubagentTool({
      pi: {
        getActiveTools: vi.fn().mockReturnValue(["read", "subagent"]),
        getThinkingLevel: vi.fn().mockReturnValue("high"),
      } as unknown as ExtensionAPI,
      instanceManager: new SubagentInstancesManager(1),
      templatesManager,
    });

    const result = await tool.execute(
      "tc-depth",
      { name: "worker", description: "Nested work", prompt: "do work" },
      undefined,
      undefined,
      ctx,
    );

    expect(result.details.config.thinkingLevel).toBe("high");
    expect(result.details.config.depth).toBe(3);
    expect(result.details.config.includedTools).toEqual(["read"]);
    expect(result.details.config.includedSubagents).toEqual([]);
  });

  it("returns id and details on provider error so follow-up can resume the subagent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-subagents-err-"));
    tempDirs.push(dir);
    const sessionFile = join(dir, "subagent-1.jsonl");
    const session = Object.assign(
      new ScriptedSessionBuilder().providerError(providerError).build(),
      { sessionFile },
    );
    vi.mocked(createAgentSession).mockResolvedValue({ session } as never);

    const ctx = makeContext();
    const templatesManager = new SubagentTemplatesManager(dir);
    vi.spyOn(templatesManager, "getTemplate").mockReturnValue(
      makeAgentTemplate({ name: "developer" }),
    );
    const tool = createSubagentTool({
      pi: {
        getActiveTools: vi.fn().mockReturnValue(["read"]),
        getThinkingLevel: vi.fn().mockReturnValue("medium"),
      } as unknown as ExtensionAPI,
      instanceManager: new SubagentInstancesManager(1),
      templatesManager,
    });

    const failed = await tool.execute(
      "tc-err-1",
      {
        name: "developer",
        description: "Initial task",
        prompt: "first attempt",
      },
      undefined,
      undefined,
      ctx,
    );

    expect(failed.isError).toBe(true);
    expect(failed.content).toEqual([
      {
        type: "text",
        text: `Subagent "developer" with id 1 failed.\nError: ${providerError}\nResume with id "1" to continue from its saved session.`,
      },
    ]);
    expect(failed.details).toMatchObject({
      status: "done",
      id: "1",
      sessionFile,
      result: { status: "error", error: providerError },
    });

    const recoveredSession = new ScriptedSessionBuilder().complete("recovered answer").build();
    session.prompt = recoveredSession.prompt.bind(recoveredSession);
    session.subscribe = recoveredSession.subscribe.bind(recoveredSession);
    session.getLastAssistantText = recoveredSession.getLastAssistantText.bind(recoveredSession);

    const resumed = await tool.execute(
      "tc-err-2",
      {
        id: failed.details.id,
        name: "developer",
        description: "Resume after error",
        prompt: "continue",
      },
      undefined,
      undefined,
      ctx,
    );

    expect(resumed.isError).toBeUndefined();
    expect(resumed.content).toEqual([
      { type: "text", text: 'Subagent "developer" with id 1 completed.' },
      { type: "text", text: "recovered answer" },
    ]);
    expect(resumed.details.id).toBe("1");
  });

  it("fails a follow-up tool call when provider returns an error", async () => {
    const ctx = makeContext();
    const instanceManager = await makeFailedManager(ctx);
    const pi = {
      getActiveTools: vi.fn().mockReturnValue([]),
      getThinkingLevel: vi.fn().mockReturnValue("medium"),
    } as unknown as ExtensionAPI;
    const tool = createSubagentTool({
      pi,
      instanceManager,
      templatesManager: new SubagentTemplatesManager(ctx.cwd),
    });

    const result = await tool.execute(
      "tool-call-1",
      {
        id: "1",
        name: "developer",
        description: "Retry task",
        prompt: "try again",
      },
      undefined,
      undefined,
      ctx,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: `Subagent "developer" with id 1 failed.\nError: ${providerError}\nResume with id "1" to continue from its saved session.`,
      },
    ]);
    expect(result.details).toMatchObject({
      status: "done",
      id: "1",
      result: { status: "error", error: providerError },
    });
  });

  it("restores the working indicator when subagent startup fails", async () => {
    const ctx = makeContext();
    const tool = createSubagentTool({
      pi: {
        getActiveTools: vi.fn().mockReturnValue([]),
        getThinkingLevel: vi.fn().mockReturnValue("medium"),
      } as unknown as ExtensionAPI,
      instanceManager: new SubagentInstancesManager(1),
      templatesManager: new SubagentTemplatesManager(ctx.cwd),
    });

    const execution = tool.execute(
      "tool-call-1",
      {
        id: "unknown",
        name: "developer",
        description: "Retry task",
        prompt: "try again",
      },
      undefined,
      undefined,
      ctx,
    );

    await expect(execution).rejects.toThrow("Unknown subagent instance");
    expect(ctx.ui.setWorkingIndicator).toHaveBeenLastCalledWith();
  });

  it("stops running render updates after Pi reports a tool error", () => {
    vi.useFakeTimers();
    const ctx = makeContext();
    const tool = createSubagentTool({
      pi: { getActiveTools: vi.fn().mockReturnValue([]) } as unknown as ExtensionAPI,
      instanceManager: new SubagentInstancesManager(1),
      templatesManager: new SubagentTemplatesManager(ctx.cwd),
    });
    const onInvalidate = vi.fn();
    const running = tool.renderResult!(
      { content: [], details: makeRunning().toEntry() },
      { expanded: false, isPartial: true },
      mockTheme,
      {
        expanded: false,
        isError: false,
        lastComponent: undefined,
        invalidate: onInvalidate,
      } as never,
    );
    vi.advanceTimersByTime(80);
    onInvalidate.mockClear();

    tool.renderResult!(
      { content: [{ type: "text", text: providerError }], details: {} } as never,
      { expanded: false, isPartial: false },
      mockTheme,
      {
        expanded: false,
        isError: true,
        lastComponent: running,
        invalidate: onInvalidate,
      } as never,
    );
    vi.advanceTimersByTime(160);

    expect(onInvalidate).not.toHaveBeenCalled();
  });

  it.each([
    "foreground",
    "background",
  ] as const)("keeps the header %s on each truncation dot", (color) => {
    const header = makeToolCard()
      .render(28)
      .find((line) => stripAnsi(line).includes("subagent"))!;
    const dots = stripAnsi(header).indexOf("...");
    expect(dots).toBeGreaterThan(0);
    const headerColor = colorAt(header, dots - 1, color);
    expect([0, 1, 2].map((offset) => colorAt(header, dots + offset, color))).toEqual([
      headerColor,
      headerColor,
      headerColor,
    ]);
  });

  it("keeps the card background after a clipped result summary", () => {
    const card = makeToolCard();
    card.updateResult({ content: [], details: makeDone().toEntry(), isError: false });

    const summary = card.render(10).find((line) => stripAnsi(line).trimStart().startsWith("✓"))!;
    expect(stripAnsi(summary)).toMatch(/^ ✓ 0 · \d {2}$/);
    expect(colorAt(summary, 9, "background")).toBe(colorAt(summary, 1, "background"));
  });

  it("renders Pi tool errors when expanded", () => {
    const ctx = makeContext();
    const tool = createSubagentTool({
      pi: { getActiveTools: vi.fn().mockReturnValue([]) } as unknown as ExtensionAPI,
      instanceManager: new SubagentInstancesManager(1),
      templatesManager: new SubagentTemplatesManager(ctx.cwd),
    });
    const result = {
      content: [{ type: "text", text: providerError }],
      details: {},
    } as never;
    const collapsed = tool.renderResult!(result, { expanded: false, isPartial: false }, mockTheme, {
      expanded: false,
      isError: true,
      lastComponent: undefined,
    } as never);
    collapsed.render(120);

    const expanded = tool.renderResult!(result, { expanded: true, isPartial: false }, mockTheme, {
      expanded: true,
      isError: true,
      lastComponent: collapsed,
    } as never);

    expect(stripAnsi(expanded.render(120).join("\n"))).toContain(providerError);
  });
});

function makeToolCard(): ToolExecutionComponent {
  initTheme("dark");
  const cwd = process.cwd();
  const tool = createSubagentTool({
    pi: {} as ExtensionAPI,
    instanceManager: new SubagentInstancesManager(1),
    templatesManager: new SubagentTemplatesManager(cwd),
  });
  return new ToolExecutionComponent(
    tool.name,
    "tool-call-1",
    { name: "developer", description: "Review the proposed changes" },
    undefined,
    tool,
    new TuiMainScreen(new ProcessTerminal()),
    cwd,
  );
}

function colorAt(line: string, column: number, color: "foreground" | "background"): string {
  const channel = color === "foreground" ? 3 : 4;
  const setColor = new RegExp(`^${channel}8;[\\d;]+m`);
  const resetColor = new RegExp(`^(?:0?|${channel}9)m`);
  const prefix = sliceByColumn(line, 0, column + 1);
  const code = prefix
    .split("\x1b[")
    .findLast((part) => setColor.test(part) || resetColor.test(part));
  return code?.match(setColor)?.[0] ?? "default";
}
