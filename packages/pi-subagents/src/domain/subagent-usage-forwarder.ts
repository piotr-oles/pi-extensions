import type { Usage } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent, UsageRecord } from "@earendil-works/pi-coding-agent";

export class SubagentUsageForwarder {
  private readonly unsubscribers = new Set<() => void>();
  private disposed = false;

  constructor(private readonly onUsage: (record: UsageRecord) => void) {}

  attach(session: AgentSession, subagentName: string): void {
    if (this.disposed) {
      return;
    }
    this.unsubscribers.add(
      session.subscribe((event) => {
        const record = extractUsageRecord(event, subagentName);
        if (record) {
          this.onUsage(record);
        }
      }),
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const unsubscribe of this.unsubscribers) {
      unsubscribe();
    }
    this.unsubscribers.clear();
  }
}

function extractUsageRecord(
  event: AgentSessionEvent,
  subagentName: string,
): UsageRecord | undefined {
  if (event.type === "message_end" && event.message.role === "assistant") {
    const message = event.message;
    if (!hasUsage(message.usage)) {
      return undefined;
    }
    return {
      kind: "subagent",
      provider: message.provider,
      model: message.responseModel ?? message.model,
      usage: message.usage,
      note: subagentName,
    };
  }

  if (event.type === "entry_appended" && event.entry.type === "usage") {
    const entry = event.entry;
    if (!hasUsage(entry.usage)) {
      return undefined;
    }
    return {
      kind: "subagent",
      provider: entry.provider,
      model: entry.model,
      usage: entry.usage,
      note: entry.note ?? subagentName,
    };
  }

  return undefined;
}

function hasUsage(usage: Usage | undefined): usage is Usage {
  if (!usage) {
    return false;
  }
  return (
    usage.input > 0 ||
    usage.output > 0 ||
    usage.cacheRead > 0 ||
    usage.cacheWrite > 0 ||
    usage.totalTokens > 0 ||
    usage.cost.total > 0
  );
}
