import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type {
  AgentSessionEvent,
  ExtensionContext,
  SessionEntry,
  UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAgentConfig, makeAgentTemplate } from "../test-helpers.js";
import type { DoneSubagent } from "./instance/done-subagent.js";
import type { SubagentConfig } from "./subagent-config.js";
import { SubagentInstancesManager } from "./subagent-instances-manager.js";
import { SubagentUsageForwarder } from "./subagent-usage-forwarder.js";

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
    DefaultResourceLoader: vi
      .fn()
      .mockImplementation(() => ({ reload: vi.fn().mockResolvedValue(undefined) })),
  };
});

vi.mock("../infrastructure/subagents-resource-loader.js", () => ({
  SubagentsResourceLoader: vi.fn().mockImplementation(() => ({})),
}));

import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";

type EventHandler = (event: AgentSessionEvent) => void | Promise<void>;

interface MockSessionOptions {
  promptImpl?: (prompt: string) => Promise<void>;
  captureSubscribe?: { handler: EventHandler | null };
}

function makeMockSession({ promptImpl, captureSubscribe }: MockSessionOptions = {}) {
  const listeners = new Set<EventHandler>();
  return {
    sessionId: "mock",
    steer: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    prompt: vi.fn().mockImplementation(promptImpl ?? (() => new Promise<void>(() => {}))),
    subscribe: vi.fn().mockImplementation((cb: EventHandler) => {
      listeners.add(cb);
      if (captureSubscribe) {
        captureSubscribe.handler = cb;
      }
      return () => {
        listeners.delete(cb);
      };
    }),
    emit: (event: AgentSessionEvent) => {
      for (const listener of listeners) {
        listener(event);
      }
    },
    getLastAssistantText: vi.fn().mockReturnValue("done result"),
    getContextUsage: vi.fn().mockReturnValue(undefined),
    getSessionStats: vi.fn().mockReturnValue({ cost: 0 }),
  };
}

function makeUsage(overrides: Partial<Usage> = {}): Usage {
  return {
    input: 100,
    output: 50,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 150,
    cost: {
      input: 0.001,
      output: 0.002,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.003,
    },
    ...overrides,
  };
}

function makeMockCtx(): ExtensionContext {
  return {
    cwd: "/tmp",
    model: undefined,
    modelRegistry: {
      getAvailable: vi.fn().mockReturnValue([]),
    },
  } as unknown as ExtensionContext;
}

function makePersistedSubagentEntry(options: {
  id: string;
  toolCallId?: string;
  sessionFile: string | undefined;
  config?: SubagentConfig;
}): SessionEntry {
  return {
    type: "message",
    id: `entry-${options.id}`,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: {
      role: "toolResult",
      toolCallId: options.toolCallId ?? `tc-${options.id}`,
      toolName: "subagent",
      content: [{ type: "text", text: `Subagent "tester" with id ${options.id} completed.` }],
      isError: false,
      timestamp: 1000,
      details: {
        status: "done",
        result: { status: "completed", message: "done", steered: false },
        id: options.id,
        prompt: "initial",
        description: "Initial",
        config: options.config ?? makeAgentConfig({ template }),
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

const template = makeAgentTemplate({ name: "tester", instructions: "do stuff" });

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((res) => setImmediate(res));
}

describe("AgentInstancesManager", () => {
  let session: ReturnType<typeof makeMockSession>;
  let ctx: ExtensionContext;
  let manager: SubagentInstancesManager;
  let tcCounter: number;

  beforeEach(() => {
    session = makeMockSession();
    ctx = makeMockCtx();
    vi.mocked(createAgentSession).mockResolvedValue({ session } as never);
    manager = new SubagentInstancesManager(4);
    tcCounter = 0;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  interface SpawnOptions {
    description: string;
    prompt: string;
    availableTools: string[];
    model?: string;
    maxTurns?: number;
    signal?: AbortSignal;
  }

  interface SpawnHandle {
    done: Promise<DoneSubagent>;
    abort: () => void;
  }

  function spawn(options: SpawnOptions): SpawnHandle {
    const controller = new AbortController();
    const signal = options.signal ?? controller.signal;
    const done = manager.spawn({
      id: manager.id(`tc-${tcCounter++}`),
      ctx,
      template,
      signal,
      onUpdate: () => {},
      description: options.description,
      prompt: options.prompt,
      availableTools: options.availableTools,
      model: options.model,
      maxTurns: options.maxTurns,
    });
    return { done, abort: () => controller.abort() };
  }

  describe("spawn", () => {
    it("returns distinct instances that can each be retrieved", async () => {
      spawn({ description: "a", prompt: "go", availableTools: [] });
      spawn({ description: "b", prompt: "go", availableTools: [] });
      await flushMicrotasks();

      const instances = manager.listInstances();
      expect(instances).toHaveLength(2);
      expect(instances[0].id).not.toBe(instances[1].id);
      expect(manager.getInstance(instances[0].id)?.id).toBe(instances[0].id);
      expect(manager.getInstance(instances[1].id)?.id).toBe(instances[1].id);
    });

    it("spawned instance config reflects description and prompt", async () => {
      spawn({ description: "task", prompt: "work", availableTools: [] });
      await flushMicrotasks();

      const instance = manager.listInstances()[0];
      expect(instance?.description).toBe("task");
      expect(instance?.prompt).toBe("work");
    });

    it("instance is 'running' after spawn when capacity is available", async () => {
      spawn({ description: "d", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.status).toBe("running");
    });

    it("instance is 'queued' when at max capacity", async () => {
      manager = new SubagentInstancesManager(1);

      spawn({ description: "a", prompt: "p1", availableTools: [] });
      spawn({ description: "b", prompt: "p2", availableTools: [] });
      await flushMicrotasks();

      expect(manager.listInstances()[1]?.status).toBe("queued");
    });

    it("spawned instance config includes active tools from pi", async () => {
      spawn({
        description: "d",
        prompt: "p",
        availableTools: ["bash", "read"],
      });
      await flushMicrotasks();

      const instance = manager.listInstances()[0];
      expect(instance?.config.includedTools).toContain("bash");
      expect(instance?.config.includedTools).toContain("read");
    });

    it("excludes subagent tool when tools is omitted", async () => {
      spawn({ description: "d", prompt: "p", availableTools: ["bash", "subagent"] });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.config.includedTools).not.toContain("subagent");
      expect(manager.listInstances()[0]?.config.includedSubagents).toEqual([]);
    });

    it("restricts tools to tools whitelist with case-insensitive matching", async () => {
      const t = makeAgentTemplate({
        tools: { kind: "allowlist", tools: ["BASH"], subagents: { kind: "none" } },
      });
      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template: t,
        description: "d",
        prompt: "p",
        availableTools: ["bash", "read", "edit"],
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.config.includedTools).toEqual(["bash"]);
    });

    it("spawns with zero tools when tools is explicitly empty []", async () => {
      const t = makeAgentTemplate({
        tools: { kind: "allowlist", tools: [], subagents: { kind: "none" } },
      });
      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template: t,
        description: "d",
        prompt: "p",
        availableTools: ["bash", "read"],
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.config.includedTools).toEqual([]);
    });

    it("throws when explicit non-empty tools resolves to zero active tools", async () => {
      const t = makeAgentTemplate({
        name: "broken",
        tools: { kind: "allowlist", tools: ["nonexistent"], subagents: { kind: "none" } },
      });
      await expect(
        manager.spawn({
          id: manager.id(`tc-${tcCounter++}`),
          ctx,
          template: t,
          description: "d",
          prompt: "p",
          availableTools: ["bash", "read"],
          signal: undefined,
          onUpdate: () => {},
        }),
      ).rejects.toThrow(/none of which match any active tool/);
    });

    it("applies disallowedTools before tools and removes conflicts", async () => {
      const t = makeAgentTemplate({
        tools: { kind: "allowlist", tools: ["read", "bash", "edit"], subagents: { kind: "none" } },
        disallowedTools: ["BASH"],
      });
      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template: t,
        description: "d",
        prompt: "p",
        availableTools: ["read", "bash", "edit", "write"],
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.config.includedTools).toEqual(["read", "edit"]);
    });

    it("applies disallowedTools when tools is omitted (excluding subagent too)", async () => {
      const t = makeAgentTemplate({ disallowedTools: ["edit", "write"] });
      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template: t,
        description: "d",
        prompt: "p",
        availableTools: ["read", "edit", "write", "bash", "subagent"],
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.config.includedTools).toEqual(["read", "bash"]);
      expect(manager.listInstances()[0]?.config.includedSubagents).toEqual([]);
    });

    it("keeps subagent tool and allowlist when subagent(a, b) is in tools", async () => {
      const t = makeAgentTemplate({
        tools: {
          kind: "allowlist",
          tools: ["bash"],
          subagents: { kind: "only", names: ["explorer", "reviewer"] },
        },
      });
      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template: t,
        description: "d",
        prompt: "p",
        availableTools: ["bash", "subagent"],
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.config.includedTools).toEqual(["bash", "subagent"]);
      expect(manager.listInstances()[0]?.config.includedSubagents).toEqual([
        "explorer",
        "reviewer",
      ]);
    });

    it("sets includedSubagents to null when bare subagent is in tools", async () => {
      const t = makeAgentTemplate({
        tools: { kind: "allowlist", tools: ["read"], subagents: { kind: "all" } },
      });
      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template: t,
        description: "d",
        prompt: "p",
        availableTools: ["read", "subagent"],
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.config.includedTools).toEqual(["read", "subagent"]);
      expect(manager.listInstances()[0]?.config.includedSubagents).toBeNull();
    });

    it("blocks spawning when subagent is in disallowedTools", async () => {
      const t = makeAgentTemplate({
        tools: {
          kind: "allowlist",
          tools: ["read"],
          subagents: { kind: "only", names: ["explorer"] },
        },
        disallowedTools: ["subagent"],
      });
      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template: t,
        description: "d",
        prompt: "p",
        availableTools: ["read", "subagent"],
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.config.includedTools).toEqual(["read"]);
      expect(manager.listInstances()[0]?.config.includedSubagents).toEqual([]);
    });

    it("withholds subagent tool once nesting reaches max depth 3", async () => {
      const t = makeAgentTemplate({
        tools: { kind: "allowlist", tools: ["read"], subagents: { kind: "all" } },
      });

      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template: t,
        description: "depth-2",
        prompt: "p",
        parentDepth: 1,
        availableTools: ["read", "subagent"],
        signal: undefined,
        onUpdate: () => {},
      });
      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template: t,
        description: "depth-3",
        prompt: "p",
        parentDepth: 2,
        availableTools: ["read", "subagent"],
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      const depth2 = manager.listInstances().find((i) => i.description === "depth-2")!;
      expect(depth2.config.depth).toBe(2);
      expect(depth2.config.includedTools).toEqual(["read", "subagent"]);
      expect(depth2.config.includedSubagents).toBeNull();

      const depth3 = manager.listInstances().find((i) => i.description === "depth-3")!;
      expect(depth3.config.depth).toBe(3);
      expect(depth3.config.includedTools).toEqual(["read"]);
      expect(depth3.config.includedSubagents).toEqual([]);
    });

    it("inherits parentThinkingLevel when template effort is omitted", async () => {
      const t = makeAgentTemplate({ effort: undefined });
      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template: t,
        description: "d",
        prompt: "p",
        parentThinkingLevel: "xhigh",
        availableTools: [],
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.config.thinkingLevel).toBe("xhigh");
    });

    it("inherits ctx.model when model is 'inherit'", async () => {
      const parentModel = { id: "claude-sonnet-4-5", name: "Sonnet", provider: "anthropic" };
      const ctxWithModel = {
        ...ctx,
        model: parentModel,
        modelRegistry: { getAvailable: vi.fn().mockReturnValue([parentModel]) },
      } as unknown as ExtensionContext;

      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx: ctxWithModel,
        template,
        description: "d",
        prompt: "p",
        model: "inherit",
        availableTools: [],
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.config.model).toBe("anthropic / claude-sonnet-4-5");
    });

    it("spawned instance config reflects model and maxTurns", async () => {
      const mockModel = { id: "gpt-4o", name: "gpt-4o", provider: "openai" };
      const ctxWithModels = {
        ...ctx,
        modelRegistry: { getAvailable: vi.fn().mockReturnValue([mockModel]) },
      } as unknown as ExtensionContext;

      manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx: ctxWithModels,
        template,
        description: "d",
        prompt: "p",
        availableTools: [],
        model: "gpt-4o",
        maxTurns: 20,
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      const instance = manager.listInstances()[0];
      expect(instance?.config.model).toBe("openai / gpt-4o");
      expect(instance?.config.maxTurns).toBe(20);
    });
  });

  describe("getInstance", () => {
    it("returns undefined for unknown id", () => {
      expect(manager.getInstance("99")).toBeUndefined();
    });

    it("returns instance matching the spawned id", async () => {
      spawn({ description: "d", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const instance = manager.listInstances()[0];
      expect(instance).toBeDefined();
      expect(manager.getInstance(instance.id)?.id).toBe(instance.id);
    });

    it("returns undefined for unknown id with status filter", () => {
      expect(manager.getInstance("99", "running")).toBeUndefined();
    });

    it("returns running instance when status matches", async () => {
      spawn({ description: "d", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const instance = manager.listInstances()[0];
      const running = manager.getInstance(instance.id, "running");
      expect(running).toBeDefined();
      expect(running?.status).toBe("running");
    });

    it("returns undefined for queued instance when filtering by running", async () => {
      manager = new SubagentInstancesManager(1);

      spawn({ description: "a", prompt: "p", availableTools: [] });
      spawn({ description: "b", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const queued2 = manager.listInstances()[1];
      expect(manager.getInstance(queued2.id, "running")).toBeUndefined();
    });

    it("returns undefined after instance is done when filtering by running", async () => {
      const handle = spawn({ description: "d", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const id = manager.listInstances()[0].id;
      handle.abort();
      await handle.done;

      expect(manager.getInstance(id, "running")).toBeUndefined();
    });
  });

  describe("listInstances", () => {
    it("returns empty array before any spawn", () => {
      expect(manager.listInstances()).toEqual([]);
    });

    it("returns all spawned instances", async () => {
      spawn({ description: "a", prompt: "p", availableTools: [] });
      spawn({ description: "b", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      expect(manager.listInstances()).toHaveLength(2);
    });

    it("sorts by numeric id ascending", async () => {
      spawn({ description: "a", prompt: "p", availableTools: [] });
      spawn({ description: "b", prompt: "p", availableTools: [] });
      spawn({ description: "c", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      expect(manager.listInstances().map((i) => i.id)).toEqual(["1", "2", "3"]);
    });
  });

  describe("abort via signal", () => {
    it("transitions queued instance to done with aborted status", async () => {
      manager = new SubagentInstancesManager(1);

      spawn({ description: "a", prompt: "p", availableTools: [] });
      const handle2 = spawn({ description: "b", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const queued2Id = manager.listInstances()[1].id;
      handle2.abort();
      const done = await handle2.done;

      expect(done).toMatchObject({ status: "done", result: { status: "aborted" } });
      expect(manager.getInstance(queued2Id)).toMatchObject({
        status: "done",
        result: { status: "aborted" },
      });
    });

    it("aborted queued instance does not start when slot opens", async () => {
      let resolveFirst!: () => void;
      const firstSession = makeMockSession({
        promptImpl: () =>
          new Promise<void>((res) => {
            resolveFirst = res;
          }),
      });
      vi.mocked(createAgentSession)
        .mockResolvedValueOnce({ session: firstSession } as never)
        .mockResolvedValueOnce({ session } as never);

      manager = new SubagentInstancesManager(1);

      const handle1 = spawn({ description: "a", prompt: "p1", availableTools: [] });
      const handle2 = spawn({ description: "b", prompt: "p2", availableTools: [] });
      await flushMicrotasks();

      const [id1, id2] = manager.listInstances().map((i) => i.id);

      handle2.abort();
      await handle2.done;
      resolveFirst();
      await handle1.done;

      expect(manager.getInstance(id1)?.status).toBe("done");
      expect(manager.getInstance(id2)).toMatchObject({
        status: "done",
        result: { status: "aborted" },
      });
    });

    it("transitions running instance to done with aborted status", async () => {
      const handle = spawn({ description: "d", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const id = manager.listInstances()[0].id;
      handle.abort();
      const done = await handle.done;

      expect(done).toBeDefined();
      expect(manager.getInstance(id)?.status).toBe("done");
    });

    it("done instance has reason 'aborted' when signal fires on running instance", async () => {
      const handle = spawn({ description: "d", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const id = manager.listInstances()[0].id;
      handle.abort();
      await handle.done;

      expect(manager.getInstance(id)).toMatchObject({
        status: "done",
        result: { status: "aborted" },
      });
    });

    it("externally provided AbortSignal aborts queued instance", async () => {
      const controller = new AbortController();
      manager = new SubagentInstancesManager(1);

      spawn({ description: "a", prompt: "p1", availableTools: [] });
      const done2 = manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template,
        description: "b",
        prompt: "p2",
        availableTools: [],
        signal: controller.signal,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      const queued2Id = manager.listInstances()[1].id;
      expect(manager.getInstance(queued2Id)?.status).toBe("queued");

      controller.abort();
      const done = await done2;

      expect(done).toMatchObject({ status: "done", result: { status: "aborted" } });
      expect(manager.getInstance(queued2Id)).toMatchObject({
        status: "done",
        result: { status: "aborted" },
      });
    });

    it("already-aborted signal prevents queued instance from starting when slot opens", async () => {
      const controller = new AbortController();
      controller.abort();

      let resolveFirst!: () => void;
      const firstSession = makeMockSession({
        promptImpl: () =>
          new Promise<void>((res) => {
            resolveFirst = res;
          }),
      });
      vi.mocked(createAgentSession)
        .mockResolvedValueOnce({ session: firstSession } as never)
        .mockResolvedValueOnce({ session } as never);

      manager = new SubagentInstancesManager(1);

      const handle1 = spawn({ description: "a", prompt: "p1", availableTools: [] });
      const done2 = manager.spawn({
        id: manager.id(`tc-${tcCounter++}`),
        ctx,
        template,
        description: "b",
        prompt: "p2",
        availableTools: [],
        signal: controller.signal,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      resolveFirst();
      const [, done] = await Promise.all([handle1.done, done2]);

      expect(manager.getInstance(manager.listInstances()[0].id)?.status).toBe("done");
      expect(done).toMatchObject({ status: "done", result: { status: "aborted" } });
    });
  });

  describe("steer", () => {
    it("is a no-op for unknown id", async () => {
      await expect(manager.steer("99", "hello")).resolves.toBeUndefined();
    });

    it("is a no-op for queued instance", async () => {
      manager = new SubagentInstancesManager(1);

      spawn({ description: "a", prompt: "p", availableTools: [] });
      spawn({ description: "b", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const queued2Id = manager.listInstances()[1].id;
      await expect(manager.steer(queued2Id, "message")).resolves.toBeUndefined();
      expect(session.steer).not.toHaveBeenCalled();
    });

    it("calls session.steer on running instance", async () => {
      spawn({ description: "d", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const id = manager.listInstances()[0].id;
      await manager.steer(id, "pivot now");

      expect(session.steer).toHaveBeenCalledWith("pivot now");
    });

    it("is a no-op after instance is done", async () => {
      const handle = spawn({ description: "d", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const id = manager.listInstances()[0].id;
      handle.abort();
      await handle.done;

      await expect(manager.steer(id, "too late")).resolves.toBeUndefined();
      expect(session.steer).not.toHaveBeenCalled();
    });
  });

  describe("queue drain", () => {
    it("starts queued agent when running agent completes", async () => {
      let resolveFirst!: () => void;
      const firstSession = makeMockSession({
        promptImpl: () =>
          new Promise<void>((res) => {
            resolveFirst = res;
          }),
      });
      const secondSession = makeMockSession();
      vi.mocked(createAgentSession)
        .mockResolvedValueOnce({ session: firstSession } as never)
        .mockResolvedValueOnce({ session: secondSession } as never);

      manager = new SubagentInstancesManager(1);

      spawn({ description: "a", prompt: "p1", availableTools: [] });
      spawn({ description: "b", prompt: "p2", availableTools: [] });
      await flushMicrotasks();

      const [id1, id2] = manager.listInstances().map((i) => i.id);

      expect(manager.getInstance(id1)?.status).toBe("running");
      expect(manager.getInstance(id2)?.status).toBe("queued");

      resolveFirst();
      await flushMicrotasks();

      expect(manager.getInstance(id1)?.status).toBe("done");
      expect(manager.getInstance(id2)?.status).toBe("running");
    });

    it("spawn promise resolves with done when agent finishes", async () => {
      let resolvePrompt!: () => void;
      const controllableSession = makeMockSession({
        promptImpl: () =>
          new Promise<void>((res) => {
            resolvePrompt = res;
          }),
      });
      vi.mocked(createAgentSession).mockResolvedValue({ session: controllableSession } as never);

      manager = new SubagentInstancesManager(1);
      const handle = spawn({ description: "d", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      expect(manager.listInstances()[0]?.status).toBe("running");
      resolvePrompt();
      const done = await handle.done;

      expect(done).toMatchObject({ status: "done", result: { status: "completed" } });
    });

    it("starts multiple agents in parallel when maxConcurrent > 1", async () => {
      manager = new SubagentInstancesManager(2);

      spawn({ description: "a", prompt: "p1", availableTools: [] });
      spawn({ description: "b", prompt: "p2", availableTools: [] });
      spawn({ description: "c", prompt: "p3", availableTools: [] });
      await flushMicrotasks();

      const instances = manager.listInstances();
      expect(instances[0]?.status).toBe("running");
      expect(instances[1]?.status).toBe("running");
      expect(instances[2]?.status).toBe("queued");
    });
  });

  describe("followUp", () => {
    it("throws for unknown id", async () => {
      await expect(
        manager.followUp({
          id: "99",
          ctx,
          prompt: "p",
          description: "d",
          signal: undefined,
          onUpdate: () => {},
        }),
      ).rejects.toThrow();
    });

    it("throws for queued instance", async () => {
      manager = new SubagentInstancesManager(1);

      spawn({ description: "a", prompt: "p", availableTools: [] });
      spawn({ description: "b", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const queued2Id = manager.listInstances()[1].id;
      await expect(
        manager.followUp({
          id: queued2Id,
          ctx,
          prompt: "p",
          description: "d",
          signal: undefined,
          onUpdate: () => {},
        }),
      ).rejects.toThrow();
    });

    it("throws for running instance", async () => {
      spawn({ description: "a", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const id = manager.listInstances()[0].id;
      await expect(
        manager.followUp({
          id,
          ctx,
          prompt: "p",
          description: "d",
          signal: undefined,
          onUpdate: () => {},
        }),
      ).rejects.toThrow();
    });

    it("transitions instance from done to running then back to done", async () => {
      const handle = spawn({ description: "a", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const id = manager.listInstances()[0].id;
      handle.abort();
      await handle.done;
      expect(manager.getInstance(id)?.status).toBe("done");

      manager.followUp({
        id,
        ctx,
        prompt: "follow",
        description: "d",
        signal: undefined,
        onUpdate: () => {},
      });
      await flushMicrotasks();

      expect(manager.getInstance(id)?.status).toBe("running");
    });

    it("resolves when follow-up completes", async () => {
      const completingSession = makeMockSession({ promptImpl: () => Promise.resolve() });
      vi.mocked(createAgentSession).mockResolvedValue({ session: completingSession } as never);

      spawn({ description: "a", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const id = manager.listInstances()[0].id;
      expect(manager.getInstance(id)?.status).toBe("done");

      const done = await manager.followUp({
        id,
        ctx,
        prompt: "follow",
        description: "d",
        signal: undefined,
        onUpdate: () => {},
      });

      expect(done).toMatchObject({ status: "done" });
      expect(manager.getInstance(id)?.status).toBe("done");
    });

    it("done instance carries follow-up prompt and description", async () => {
      const completingSession = makeMockSession({ promptImpl: () => Promise.resolve() });
      vi.mocked(createAgentSession).mockResolvedValue({ session: completingSession } as never);

      spawn({ description: "original-desc", prompt: "original-prompt", availableTools: [] });
      await flushMicrotasks();

      const id = manager.listInstances()[0].id;

      await manager.followUp({
        id,
        ctx,
        prompt: "follow-prompt",
        description: "follow-desc",
        signal: undefined,
        onUpdate: () => {},
      });

      const done = manager.getInstance(id);
      expect(done?.prompt).toBe("follow-prompt");
      expect(done?.description).toBe("follow-desc");
    });

    it("can chain multiple follow-ups on the same id", async () => {
      const completingSession = makeMockSession({ promptImpl: () => Promise.resolve() });
      vi.mocked(createAgentSession).mockResolvedValue({ session: completingSession } as never);

      spawn({ description: "a", prompt: "p", availableTools: [] });
      await flushMicrotasks();

      const id = manager.listInstances()[0].id;

      await manager.followUp({
        id,
        ctx,
        prompt: "follow-1",
        description: "d",
        signal: undefined,
        onUpdate: () => {},
      });
      expect(manager.getInstance(id)?.status).toBe("done");

      await manager.followUp({
        id,
        ctx,
        prompt: "follow-2",
        description: "d",
        signal: undefined,
        onUpdate: () => {},
      });
      expect(manager.getInstance(id)?.prompt).toBe("follow-2");
    });
  });

  it("records each run's cost separately when a follow-up reuses the session", async () => {
    let cost = 0;
    const session = makeMockSession({
      promptImpl: async (prompt: string) => {
        cost += prompt === "first" ? 0.012 : 0.003;
      },
    });
    session.getSessionStats.mockImplementation(() => ({ cost }));
    vi.mocked(createAgentSession).mockResolvedValue({ session } as never);

    const first = await spawn({ description: "First", prompt: "first", availableTools: [] }).done;
    cost += 0.001;
    const followUp = await manager.followUp({
      id: first.id,
      ctx,
      prompt: "follow-up",
      description: "Follow up",
      signal: undefined,
      onUpdate: () => {},
    });

    expect(first.toEntry().cost).toBeCloseTo(0.012, 6);
    expect(followUp.toEntry().cost).toBeCloseTo(0.003, 6);
  });

  describe("usage reporting", () => {
    it("attaches spawned session to usageForwarder and continues reporting on followUp", async () => {
      const records: UsageRecord[] = [];
      const usageForwarder = new SubagentUsageForwarder((record) => records.push(record));
      manager = new SubagentInstancesManager(4, { usageForwarder });

      const firstUsage = makeUsage({ input: 100, output: 10, totalTokens: 110 });
      const followUpUsage = makeUsage({ input: 200, output: 20, totalTokens: 220 });
      let runCount = 0;
      const s = makeMockSession({
        promptImpl: async () => {
          runCount++;
          s.emit({
            type: "message_end",
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              usage: runCount === 1 ? firstUsage : followUpUsage,
            },
          } as unknown as AgentSessionEvent);
        },
      });
      vi.mocked(createAgentSession).mockResolvedValue({ session: s } as never);

      const first = await spawn({ description: "a", prompt: "p1", availableTools: [] }).done;
      expect(records).toHaveLength(1);

      await manager.followUp({
        id: first.id,
        ctx,
        prompt: "p2",
        description: "b",
        signal: undefined,
        onUpdate: () => {},
      });

      expect(records).toEqual([
        {
          kind: "subagent",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          usage: firstUsage,
          note: "tester",
        },
        {
          kind: "subagent",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          usage: followUpUsage,
          note: "tester",
        },
      ]);
    });

    it("does not forward usage if usageForwarder is disposed while session creation is in flight", async () => {
      const records: UsageRecord[] = [];
      const usageForwarder = new SubagentUsageForwarder((record) => records.push(record));
      manager = new SubagentInstancesManager(4, { usageForwarder });

      const s = makeMockSession();
      let resolveCreate!: (value: unknown) => void;
      vi.mocked(createAgentSession).mockReturnValue(
        new Promise((res) => {
          resolveCreate = res;
        }) as never,
      );

      spawn({ description: "a", prompt: "p", availableTools: [] });
      usageForwarder.dispose();
      resolveCreate({ session: s });
      await flushMicrotasks();

      s.emit({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          usage: makeUsage(),
        },
      } as unknown as AgentSessionEvent);

      expect(records).toEqual([]);
    });
  });

  describe("resuming persisted subagents", () => {
    const tempDirs: string[] = [];

    afterEach(() => {
      for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    function createTempSessionFile(name = "subagent.jsonl"): string {
      const dir = mkdtempSync(join(tmpdir(), "pi-subagents-test-"));
      tempDirs.push(dir);
      const file = join(dir, name);
      writeFileSync(file, '{"type":"session","version":3,"id":"s1","cwd":"/tmp"}\n');
      return file;
    }

    it("throws when the persisted session file no longer exists on disk", async () => {
      const missingFile = join(tmpdir(), "pi-subagents-missing-file-does-not-exist.jsonl");
      const completingSession = makeMockSession({ promptImpl: () => Promise.resolve() });
      vi.mocked(createAgentSession).mockResolvedValue({ session: completingSession } as never);
      manager.restore([makePersistedSubagentEntry({ id: "1", sessionFile: missingFile })]);

      await expect(
        manager.followUp({
          id: "1",
          ctx,
          prompt: "continue",
          description: "Continue",
          signal: undefined,
          onUpdate: () => {},
        }),
      ).rejects.toThrow(
        `Cannot resume subagent with id 1: session file not found (${missingFile}).`,
      );
      expect(SessionManager.open).not.toHaveBeenCalled();
    });

    it("rejects a concurrent follow-up while the persisted session is still reopening", async () => {
      const sessionFile = createTempSessionFile();
      const completingSession = makeMockSession({ promptImpl: () => Promise.resolve() });
      let resolveOpen!: (value: unknown) => void;
      vi.mocked(createAgentSession).mockReturnValue(
        new Promise((res) => {
          resolveOpen = res;
        }) as never,
      );
      manager.restore([makePersistedSubagentEntry({ id: "1", sessionFile })]);

      const first = manager.followUp({
        id: "1",
        ctx,
        prompt: "first",
        description: "First",
        signal: undefined,
        onUpdate: () => {},
      });
      const second = manager.followUp({
        id: "1",
        ctx,
        prompt: "second",
        description: "Second",
        signal: undefined,
        onUpdate: () => {},
      });
      const secondAssertion = expect(second).rejects.toThrow(
        "Subagent with id 1 is not done, can't follow-up yet.",
      );
      await flushMicrotasks();
      resolveOpen({ session: completingSession });

      await secondAssertion;
      await expect(first).resolves.toMatchObject({ status: "done", prompt: "first" });
      expect(SessionManager.open).toHaveBeenCalledTimes(1);
    });
  });
});
