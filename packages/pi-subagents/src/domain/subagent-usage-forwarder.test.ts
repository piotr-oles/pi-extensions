import type { Usage } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent, UsageRecord } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { SubagentUsageForwarder } from "./subagent-usage-forwarder.js";

type Listener = (event: AgentSessionEvent) => void;

function makeSession() {
  const listeners = new Set<Listener>();
  const session = {
    subscribe: (listener: Listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as AgentSession;

  return {
    session,
    listenerCount: () => listeners.size,
    emit: (event: AgentSessionEvent) => {
      for (const listener of listeners) {
        listener(event);
      }
    },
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

describe("SubagentUsageForwarder", () => {
  it("reports usage for each assistant message_end across turns", () => {
    const records: UsageRecord[] = [];
    const forwarder = new SubagentUsageForwarder((record) => records.push(record));
    const { session, emit } = makeSession();
    forwarder.attach(session, "tester");

    const turn1Usage = makeUsage({ input: 100, output: 25, totalTokens: 125 });
    const turn2Usage = makeUsage({ input: 300, output: 80, totalTokens: 380 });

    emit({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: turn1Usage,
      },
    } as unknown as AgentSessionEvent);
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: turn2Usage,
      },
    } as unknown as AgentSessionEvent);

    expect(records).toEqual([
      {
        kind: "subagent",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: turn1Usage,
        note: "tester",
      },
      {
        kind: "subagent",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: turn2Usage,
        note: "tester",
      },
    ]);
  });

  it("prefers responseModel over model when present on assistant message", () => {
    const records: UsageRecord[] = [];
    const forwarder = new SubagentUsageForwarder((record) => records.push(record));
    const { session, emit } = makeSession();
    forwarder.attach(session, "tester");

    const usage = makeUsage();
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        responseModel: "claude-sonnet-4-5-20250929",
        usage,
      },
    } as unknown as AgentSessionEvent);

    expect(records).toEqual([
      {
        kind: "subagent",
        provider: "anthropic",
        model: "claude-sonnet-4-5-20250929",
        usage,
        note: "tester",
      },
    ]);
  });

  it("skips zero-usage assistant messages and non-assistant messages", () => {
    const records: UsageRecord[] = [];
    const forwarder = new SubagentUsageForwarder((record) => records.push(record));
    const { session, emit } = makeSession();
    forwarder.attach(session, "tester");

    const emptyUsage = makeUsage({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });

    emit({
      type: "message_end",
      message: { role: "user", content: "hi" },
    } as unknown as AgentSessionEvent);
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "google",
        model: "gemini-2.5-pro",
        stopReason: "error",
        usage: emptyUsage,
      },
    } as unknown as AgentSessionEvent);

    expect(records).toEqual([]);
  });

  it("reports token usage even when cost is zero (e.g. local models)", () => {
    const records: UsageRecord[] = [];
    const forwarder = new SubagentUsageForwarder((record) => records.push(record));
    const { session, emit } = makeSession();
    forwarder.attach(session, "tester");

    const freeUsage = makeUsage({
      input: 400,
      output: 100,
      totalTokens: 500,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });

    emit({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "ollama",
        model: "qwen2.5-coder",
        usage: freeUsage,
      },
    } as unknown as AgentSessionEvent);

    expect(records).toEqual([
      {
        kind: "subagent",
        provider: "ollama",
        model: "qwen2.5-coder",
        usage: freeUsage,
        note: "tester",
      },
    ]);
  });

  it("forwards nested usage entries appended to the child session", () => {
    const records: UsageRecord[] = [];
    const forwarder = new SubagentUsageForwarder((record) => records.push(record));
    const { session, emit } = makeSession();
    forwarder.attach(session, "tester");

    const nestedUsage = makeUsage({ input: 50, output: 20, totalTokens: 70 });
    const untaggedUsage = makeUsage({ input: 10, output: 5, totalTokens: 15 });

    emit({
      type: "entry_appended",
      entry: {
        type: "usage",
        id: "u1",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        kind: "subagent",
        provider: "openai",
        model: "gpt-4o-mini",
        usage: nestedUsage,
        note: "explorer",
      },
    } as unknown as AgentSessionEvent);
    emit({
      type: "entry_appended",
      entry: {
        type: "usage",
        id: "u2",
        parentId: "u1",
        timestamp: "2026-01-01T00:00:01.000Z",
        kind: "cache_warm",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: untaggedUsage,
      },
    } as unknown as AgentSessionEvent);

    expect(records).toEqual([
      {
        kind: "subagent",
        provider: "openai",
        model: "gpt-4o-mini",
        usage: nestedUsage,
        note: "explorer",
      },
      {
        kind: "subagent",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: untaggedUsage,
        note: "tester",
      },
    ]);
  });

  it("stops forwarding and detaches all sessions on dispose()", () => {
    const records: UsageRecord[] = [];
    const forwarder = new SubagentUsageForwarder((record) => records.push(record));
    const first = makeSession();
    const second = makeSession();

    forwarder.attach(first.session, "alpha");
    forwarder.attach(second.session, "beta");
    expect(first.listenerCount()).toBe(1);
    expect(second.listenerCount()).toBe(1);

    forwarder.dispose();
    expect(first.listenerCount()).toBe(0);
    expect(second.listenerCount()).toBe(0);

    first.emit({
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

  it("does not subscribe when attach() is called after dispose()", () => {
    const records: UsageRecord[] = [];
    const forwarder = new SubagentUsageForwarder((record) => records.push(record));
    forwarder.dispose();

    const { session, listenerCount, emit } = makeSession();
    forwarder.attach(session, "tester");

    expect(listenerCount()).toBe(0);
    emit({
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
