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
    mkdirSync(join(agentDir, "subagents"), { recursive: true });
    writeFileSync(
      join(agentDir, "subagents", "developer.md"),
      "---\ndescription: Implements code\n---\nWrite clean code.\n",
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

  it("document broken subagent id restoration and collision after session_start", async () => {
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
    // Broken: session_start does not restore historical toolCallId -> id mappings
    expect(stripAnsi(renderedCall.render(80).join("\n"))).toContain("#1");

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

    // Broken: new subagent allocates id "2", colliding with historical subagent #2
    expect(result.details.id).toBe("2");
  });
});
