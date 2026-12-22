import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionToolContext,
  SessionEntry,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createAgentSession, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubagentSessionEntry } from "./domain/types.js";
import piSubagents from "./index.js";
import { ScriptedSessionBuilder } from "./test-helpers/scripted-session-builder.js";
import { makeAgentConfig, makeAgentTemplate, mockTheme } from "./test-helpers.js";
import type { SubagentToolParams } from "./tools/types.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...original,
    createAgentSession: vi.fn(),
    getAgentDir: vi.fn(),
    SessionManager: {
      create: vi.fn().mockReturnValue({ appendCustomEntry: vi.fn() }),
      open: vi.fn().mockReturnValue({ appendCustomEntry: vi.fn() }),
    },
    SettingsManager: { create: vi.fn().mockReturnValue({}) },
  };
});

type EventHandler = (event: unknown, ctx: ExtensionToolContext) => unknown;
type SubagentTool = ToolDefinition<typeof SubagentToolParams, SubagentSessionEntry>;

function makePersistedEntry(options: {
  id: string;
  toolCallId: string;
  sessionFile: string;
}): SessionEntry {
  return {
    type: "message",
    id: `entry-${options.id}`,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: {
      role: "toolResult",
      toolCallId: options.toolCallId,
      toolName: "subagent",
      content: [{ type: "text", text: `Subagent "developer" with id ${options.id} completed.` }],
      isError: false,
      timestamp: 1000,
      details: {
        status: "done",
        result: { status: "completed", message: "done", steered: false },
        id: options.id,
        prompt: "initial",
        description: "Initial",
        config: makeAgentConfig({
          template: makeAgentTemplate({ name: "developer" }),
          includedTools: ["read"],
        }),
        sessionFile: options.sessionFile,
        startedAt: 100,
        doneAt: 200,
        duration: 100,
        turns: 1,
        usage: undefined,
        cost: 0.01,
      },
    },
  } as unknown as SessionEntry;
}

function makeCtx(branch: SessionEntry[]): ExtensionToolContext {
  return {
    cwd: "/tmp",
    model: undefined,
    modelRegistry: { getAvailable: vi.fn().mockReturnValue([]) },
    sessionManager: {
      getEntries: vi.fn().mockReturnValue(branch),
      getBranch: vi.fn().mockReturnValue(branch),
    },
    ui: {
      theme: { fg: vi.fn((_color, text: string) => text) },
      setWorkingIndicator: vi.fn(),
      setWorkingMessage: vi.fn(),
    },
  } as unknown as ExtensionToolContext;
}

describe("pi-subagents session lifecycle", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    const agentDir = mkdtempSync(join(tmpdir(), "pi-subagents-agent-"));
    tempDirs.push(agentDir);
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    writeFileSync(
      join(agentDir, "agents", "developer.md"),
      "---\nname: developer\ndescription: Implements code\n---\nWrite clean code.\n",
    );
    vi.mocked(getAgentDir).mockReturnValue(agentDir);
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createSessionFile(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-subagents-sess-"));
    tempDirs.push(dir);
    const file = join(dir, name);
    writeFileSync(file, '{"type":"session","version":3,"id":"s1","cwd":"/tmp"}\n');
    return file;
  }

  async function startExtension(): Promise<{
    tool: SubagentTool;
    handlers: Map<string, EventHandler>;
  }> {
    let registeredTool: SubagentTool | undefined;
    const handlers = new Map<string, EventHandler>();
    const pi = {
      registerFlag: vi.fn(),
      registerTool: vi.fn((tool: SubagentTool) => {
        registeredTool = tool;
      }),
      registerCommand: vi.fn(),
      getFlag: vi.fn().mockReturnValue("4"),
      on: vi.fn((event: string, handler: EventHandler) => {
        handlers.set(event, handler);
      }),
      appendUsage: vi.fn(),
      getActiveTools: vi.fn().mockReturnValue(["read"]),
      getThinkingLevel: vi.fn().mockReturnValue("off"),
      setActiveTools: vi.fn(),
      setThinkingLevel: vi.fn(),
      setModel: vi.fn().mockResolvedValue(true),
    } as unknown as ExtensionAPI;

    await piSubagents(pi);
    return { tool: registeredTool!, handlers };
  }

  it("preserves historical subagent ids and avoids id collisions when spawning after session_start", async () => {
    const file1 = createSessionFile("subagent-1.jsonl");
    const file2 = createSessionFile("subagent-2.jsonl");
    const file3 = createSessionFile("subagent-3.jsonl");
    const branch = [
      makePersistedEntry({ id: "1", toolCallId: "tc-1", sessionFile: file1 }),
      makePersistedEntry({ id: "2", toolCallId: "tc-2", sessionFile: file2 }),
    ];
    const ctx = makeCtx(branch);

    const { tool, handlers } = await startExtension();
    await handlers.get("session_start")?.({ type: "session_start", reason: "resume" }, ctx);

    const renderedCall = tool.renderCall!(
      { name: "developer", description: "Second", prompt: "initial" },
      mockTheme,
      { toolCallId: "tc-2", isPartial: false, expanded: false } as never,
    );
    expect(stripAnsi(renderedCall.render(80).join("\n"))).toContain("#2");

    const spawnedSession = Object.assign(
      new ScriptedSessionBuilder().complete("third answer").build(),
      { sessionFile: file3 },
    );
    vi.mocked(SessionManager.create).mockReturnValue({ appendCustomEntry: vi.fn() } as never);
    vi.mocked(createAgentSession).mockResolvedValue({ session: spawnedSession } as never);

    const result = await tool.execute(
      "tc-3",
      { name: "developer", description: "Third", prompt: "third task" },
      undefined,
      undefined,
      ctx,
    );

    expect(result.details.id).toBe("3");
  });

  it("prunes abandoned subagents and resets ids on session_tree branch switch", async () => {
    const file1 = createSessionFile("subagent-1.jsonl");
    const file2 = createSessionFile("subagent-2.jsonl");
    const file2New = createSessionFile("subagent-2-new.jsonl");
    const session1 = Object.assign(new ScriptedSessionBuilder().complete("first").build(), {
      sessionFile: file1,
    });
    const session2 = Object.assign(new ScriptedSessionBuilder().complete("second").build(), {
      sessionFile: file2,
    });
    const session2New = Object.assign(new ScriptedSessionBuilder().complete("new second").build(), {
      sessionFile: file2New,
    });
    vi.mocked(SessionManager.create).mockReturnValue({ appendCustomEntry: vi.fn() } as never);
    vi.mocked(createAgentSession)
      .mockResolvedValueOnce({ session: session1 } as never)
      .mockResolvedValueOnce({ session: session2 } as never)
      .mockResolvedValueOnce({ session: session2New } as never);

    const { tool, handlers } = await startExtension();
    const initialCtx = makeCtx([]);
    await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, initialCtx);

    await tool.execute(
      "tc-1",
      { name: "developer", description: "First", prompt: "first task" },
      undefined,
      undefined,
      initialCtx,
    );
    await tool.execute(
      "tc-2",
      { name: "developer", description: "Second", prompt: "second task" },
      undefined,
      undefined,
      initialCtx,
    );

    const branchedCtx = makeCtx([
      makePersistedEntry({ id: "1", toolCallId: "tc-1", sessionFile: file1 }),
    ]);
    await handlers.get("session_tree")?.({ type: "session_tree" }, branchedCtx);

    await expect(
      tool.execute(
        "tc-follow-abandoned",
        { id: "2", name: "developer", description: "Follow abandoned", prompt: "continue" },
        undefined,
        undefined,
        branchedCtx,
      ),
    ).rejects.toThrow("Unknown subagent instance with id 2.");

    const followUp1 = await tool.execute(
      "tc-follow-1",
      { id: "1", name: "developer", description: "Follow first", prompt: "more" },
      undefined,
      undefined,
      branchedCtx,
    );
    expect(followUp1.details.id).toBe("1");
    expect(SessionManager.open).not.toHaveBeenCalled();

    const spawnedOnBranch = await tool.execute(
      "tc-new-2",
      { name: "developer", description: "New second", prompt: "alternate path" },
      undefined,
      undefined,
      branchedCtx,
    );
    expect(spawnedOnBranch.details.id).toBe("2");
  });

  it("resumes a pre-change persisted subagent config with includedSkills and missing depth", async () => {
    const file1 = createSessionFile("subagent-legacy.jsonl");
    const legacyEntry = {
      type: "message",
      id: "entry-legacy",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-legacy",
        toolName: "subagent",
        content: [{ type: "text", text: 'Subagent "developer" with id 1 completed.' }],
        isError: false,
        timestamp: 1000,
        details: {
          status: "done",
          result: { status: "completed", message: "done", steered: false },
          id: "1",
          prompt: "initial",
          description: "Initial",
          config: {
            model: undefined,
            thinkingLevel: "high",
            graceTurns: 5,
            includedTools: ["read"],
            includedSubagents: [],
            template: {
              name: "developer",
              description: "Implements code",
              instructions: "Write clean code.",
              source: "global",
              includedTools: ["read"],
              includedSkills: ["tdd"],
              includedSubagents: undefined,
              thinkingLevel: "high",
              maxTurns: 10,
              graceTurns: 5,
              model: undefined,
              enabled: true,
              filePath: undefined,
            },
          },
          sessionFile: file1,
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
      new ScriptedSessionBuilder().complete("resumed legacy").build(),
      { sessionFile: file1 },
    );
    vi.mocked(SessionManager.open).mockReturnValue({ appendCustomEntry: vi.fn() } as never);
    vi.mocked(createAgentSession).mockResolvedValue({ session: reopenedSession } as never);

    const ctx = makeCtx([legacyEntry]);
    const { tool, handlers } = await startExtension();
    await handlers.get("session_start")?.({ type: "session_start", reason: "resume" }, ctx);

    const result = await tool.execute(
      "tc-follow-legacy",
      { id: "1", name: "developer", description: "Continue legacy", prompt: "keep going" },
      undefined,
      undefined,
      ctx,
    );

    expect(result.details.config.depth).toBe(1);
    expect(result.details.config.template.skills).toEqual(["tdd"]);
    expect(result.details.config.template.effort).toBe("high");
    expect(result.details.config.includedTools).toEqual(["read"]);
  });

  it("resumes a persisted errored subagent after session_start", async () => {
    const file1 = createSessionFile("subagent-errored.jsonl");
    const erroredEntry = {
      type: "message",
      id: "entry-errored",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-errored",
        toolName: "subagent",
        content: [
          {
            type: "text",
            text: 'Subagent "developer" with id 1 failed.\nError: fetch failed: Connect Timeout Error',
          },
        ],
        isError: true,
        timestamp: 1000,
        details: {
          status: "done",
          result: { status: "error", error: "fetch failed: Connect Timeout Error" },
          id: "1",
          prompt: "initial",
          description: "Initial",
          config: makeAgentConfig({
            template: makeAgentTemplate({ name: "developer" }),
            includedTools: ["read"],
          }),
          sessionFile: file1,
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
      new ScriptedSessionBuilder().complete("resumed after error").build(),
      { sessionFile: file1 },
    );
    vi.mocked(SessionManager.open).mockReturnValue({ appendCustomEntry: vi.fn() } as never);
    vi.mocked(createAgentSession).mockResolvedValue({ session: reopenedSession } as never);

    const ctx = makeCtx([erroredEntry]);
    const { tool, handlers } = await startExtension();
    await handlers.get("session_start")?.({ type: "session_start", reason: "resume" }, ctx);

    const result = await tool.execute(
      "tc-follow-errored",
      { id: "1", name: "developer", description: "Resume errored", prompt: "continue" },
      undefined,
      undefined,
      ctx,
    );

    expect(SessionManager.open).toHaveBeenCalledWith(file1, expect.any(String));
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: 'Subagent "developer" with id 1 completed.' },
      { type: "text", text: "resumed after error" },
    ]);
    expect(result.details.id).toBe("1");
  });
});
