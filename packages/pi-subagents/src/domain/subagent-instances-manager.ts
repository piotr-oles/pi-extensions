import { join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  type ExtensionContext,
  getAgentDir,
  type SessionEntry,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { SUBAGENT_INIT_ENTRY_TYPE } from "../constants.js";
import type { DoneSubagent, DoneSubagentSessionEntry } from "./instance/done-subagent.js";
import { PersistedSubagent } from "./instance/persisted-subagent.js";
import { QueuedSubagent } from "./instance/queued-subagent.js";
import {
  MAX_SUBAGENT_DEPTH,
  normalizeSubagentConfig,
  type SubagentConfig,
  type SubagentEntry,
} from "./subagent-config.js";
import { buildModelKey, findModel } from "./subagent-model.js";
import { SubagentResourceLoader } from "./subagent-resource-loader.js";
import { SubagentStore } from "./subagent-store.js";
import type { SubagentTemplate } from "./subagent-template.js";
import type { SubagentUsageForwarder } from "./subagent-usage-forwarder.js";
import type { Subagent, SubagentByStatus, SubagentId, SubagentStatus } from "./types.js";

const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";
const DEFAULT_GRACE_TURNS = 5;

interface SpawnParams {
  id: SubagentId;
  ctx: ExtensionContext;
  template: SubagentTemplate;
  prompt: string;
  description: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  parentThinkingLevel?: ThinkingLevel;
  parentDepth?: number;
  maxTurns?: number;
  graceTurns?: number;
  availableTools: string[];
  signal: AbortSignal | undefined;
  onUpdate: (instance: Subagent) => void;
}
interface FollowUpParams {
  id: SubagentId;
  ctx: ExtensionContext;
  prompt: string;
  description: string;
  signal: AbortSignal | undefined;
  onUpdate: (instance: Subagent) => void;
}

type ToolCallId = string;

export interface SubagentInstancesManagerOptions {
  usageForwarder?: SubagentUsageForwarder;
}

export class SubagentInstancesManager {
  private readonly ids = new Map<ToolCallId, SubagentId>();
  private nextId = 1;
  private readonly opening = new Set<SubagentId>();
  private readonly store: SubagentStore;
  private readonly usageForwarder: SubagentUsageForwarder | undefined;

  constructor(maxConcurrent: number, options: SubagentInstancesManagerOptions = {}) {
    this.store = new SubagentStore({ maxConcurrent });
    this.usageForwarder = options.usageForwarder;
  }

  restore(entries: readonly SessionEntry[]): void {
    this.ids.clear();
    this.nextId = 1;
    const persisted = new Map<SubagentId, PersistedSubagent>();
    for (const { toolCallId, details } of readPersistedSubagents(entries)) {
      this.ids.set(toolCallId, details.id);
      persisted.set(details.id, new PersistedSubagent(details));
      const numericId = Number.parseInt(details.id, 10);
      if (String(numericId) === details.id && numericId >= this.nextId) {
        this.nextId = numericId + 1;
      }
    }
    this.store.restore(Array.from(persisted.values()));
  }

  id(toolCallId: ToolCallId): SubagentId {
    const existing = this.ids.get(toolCallId);
    if (existing) {
      return existing;
    }
    const id = String(this.nextId++);
    this.ids.set(toolCallId, id);
    return id;
  }

  async spawn({
    id,
    ctx,
    template,
    prompt,
    description,
    model,
    thinkingLevel,
    parentThinkingLevel,
    parentDepth,
    maxTurns,
    graceTurns,
    availableTools,
    signal,
    onUpdate,
  }: SpawnParams): Promise<DoneSubagent> {
    if (this.store.has(id)) {
      throw new Error(`Subagent with id "${id}" already exists.`);
    }

    const childDepth = (parentDepth ?? 0) + 1;
    const { includedTools, includedSubagents } = this.resolveToolsAndSubagents(
      template,
      availableTools,
      childDepth,
    );
    const resolvedModel = findModel(ctx.modelRegistry, model ?? template.model) ?? ctx.model;
    const config: SubagentConfig = {
      template,
      model: resolvedModel ? buildModelKey(resolvedModel.provider, resolvedModel.id) : undefined,
      thinkingLevel:
        thinkingLevel ?? template.effort ?? parentThinkingLevel ?? DEFAULT_THINKING_LEVEL,
      maxTurns: maxTurns ?? template.maxTurns,
      graceTurns: graceTurns ?? template.graceTurns ?? DEFAULT_GRACE_TURNS,
      depth: childDepth,
      includedTools,
      includedSubagents,
    };
    const session = await this.createSession(ctx.cwd, config, resolvedModel);
    const queued = new QueuedSubagent({
      id,
      prompt,
      description,
      config,
      session,
    });
    onUpdate(queued);

    return new Promise((resolve) => {
      this.store.enqueue({
        signal,
        queued,
        onUpdate,
        onDone: resolve,
      });
    });
  }

  async followUp({
    id,
    ctx,
    prompt,
    description,
    signal,
    onUpdate,
  }: FollowUpParams): Promise<DoneSubagent> {
    if (this.opening.has(id)) {
      throw new Error(`Subagent with id ${id} is not done, can't follow-up yet.`);
    }
    const instance = this.store.get(id);
    if (!instance) {
      throw new Error(`Unknown subagent instance with id ${id}.`);
    }

    if (instance.status === "done") {
      return this.enqueueSubagent(instance.followUp({ prompt, description }), signal, onUpdate);
    }

    if (instance.status === "persisted") {
      this.opening.add(id);
      try {
        const queued = await instance.followUp({
          prompt,
          description,
          openSession: (sessionFile, config) => {
            const resolvedModel = findModel(ctx.modelRegistry, config.model) ?? ctx.model;
            return this.openSession(ctx.cwd, config, resolvedModel, sessionFile);
          },
        });
        return this.enqueueSubagent(queued, signal, onUpdate);
      } finally {
        this.opening.delete(id);
      }
    }

    throw new Error(`Subagent with id ${id} is not done, can't follow-up yet.`);
  }

  async steer(id: string, message: string): Promise<void> {
    this.store.steer(id, message);
  }

  getInstance<TStatus extends SubagentStatus>(
    id: string,
    status: TStatus,
  ): SubagentByStatus<TStatus> | undefined;
  getInstance(id: string): Subagent | undefined;
  getInstance(id: string, status?: SubagentStatus): Subagent | undefined {
    const instance = this.store.get(id);
    if (status && instance?.status !== status) {
      return undefined;
    }
    return instance;
  }

  listInstances<TStatus extends SubagentStatus>(status: TStatus): SubagentByStatus<TStatus>[];
  listInstances(): Subagent[];
  listInstances(status?: SubagentStatus): Subagent[] {
    const allInstances = this.store.list();
    const selectedInstances = status
      ? allInstances.filter((instance) => instance.status === status)
      : allInstances;

    // TODO: find better sorting mechanism
    return selectedInstances.sort(
      (instanceA, instanceB) => Number(instanceA.id) - Number(instanceB.id),
    );
  }

  isRunning(): boolean {
    const running = this.listInstances("running");
    return running.length > 0;
  }

  private enqueueSubagent(
    queued: QueuedSubagent,
    signal: AbortSignal | undefined,
    onUpdate: (instance: Subagent) => void,
  ): Promise<DoneSubagent> {
    onUpdate(queued);

    return new Promise((resolve) => {
      this.store.enqueue({
        signal,
        queued,
        onUpdate,
        onDone: resolve,
      });
    });
  }

  private resolveToolsAndSubagents(
    template: SubagentTemplate,
    availableTools: string[],
    childDepth: number,
  ): { includedTools: string[]; includedSubagents: string[] | null } {
    const denied = new Set((template.disallowedTools ?? []).map((t) => t.toLowerCase()));
    const pool = availableTools.filter((t) => !denied.has(t.toLowerCase()));

    if (template.tools.kind === "inherit") {
      return {
        includedTools: pool.filter((t) => t.toLowerCase() !== "subagent"),
        includedSubagents: [],
      };
    }

    const { tools: nonSubagentTools, subagents } = template.tools;
    const requestedTools = [
      ...nonSubagentTools,
      ...(subagents.kind !== "none" ? ["subagent"] : []),
    ];

    if (requestedTools.length === 0) {
      return {
        includedTools: [],
        includedSubagents: [],
      };
    }

    const allowed = new Set(requestedTools.map((t) => t.toLowerCase()));
    const matched = pool.filter((t) => allowed.has(t.toLowerCase()));
    if (matched.length === 0) {
      throw new Error(
        `Subagent "${template.name}" specifies tools [${requestedTools.join(", ")}], none of which match any active tool.`,
      );
    }

    const canSpawn =
      subagents.kind !== "none" &&
      !denied.has("subagent") &&
      childDepth < MAX_SUBAGENT_DEPTH &&
      matched.some((t) => t.toLowerCase() === "subagent");

    if (!canSpawn) {
      return {
        includedTools: matched.filter((t) => t.toLowerCase() !== "subagent"),
        includedSubagents: [],
      };
    }

    return {
      includedTools: matched,
      includedSubagents: subagents.kind === "all" ? null : [...subagents.names],
    };
  }

  private resolveSessionsDir(cwd: string): string {
    // TODO: pi-coding-agent doesn't expose a public API for cwd encoding.
    // This mirrors the internal implementation. If that changes, subagent sessions become orphaned.
    // Track: expose a stable encodeSessionCwd() API upstream.
    const resolvedCwd = resolve(cwd);
    const encodedCwd = `--${resolvedCwd.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`;
    return join(getAgentDir(), "sessions", "subagents", encodedCwd);
  }

  private async createSession(
    cwd: string,
    config: SubagentConfig,
    model: Model<Api> | undefined,
  ): Promise<AgentSession> {
    const sessionManager = SessionManager.create(cwd, this.resolveSessionsDir(cwd));
    const session = await this.initAgentSession(cwd, config, model, sessionManager);
    sessionManager.appendCustomEntry(SUBAGENT_INIT_ENTRY_TYPE, {
      config,
    } satisfies SubagentEntry);
    return session;
  }

  private async openSession(
    cwd: string,
    config: SubagentConfig,
    model: Model<Api> | undefined,
    sessionFile: string,
  ): Promise<AgentSession> {
    const sessionManager = SessionManager.open(sessionFile, this.resolveSessionsDir(cwd));
    return this.initAgentSession(cwd, config, model, sessionManager);
  }

  private async initAgentSession(
    cwd: string,
    config: SubagentConfig,
    model: Model<Api> | undefined,
    sessionManager: SessionManager,
  ): Promise<AgentSession> {
    const resourceLoader = new SubagentResourceLoader(cwd, config);
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      sessionManager,
      settingsManager: SettingsManager.create(cwd),
      model,
      tools: config.includedTools,
      resourceLoader,
      thinkingLevel: config.thinkingLevel,
    });
    this.usageForwarder?.attach(session, config.template.name);
    return session;
  }
}

function readPersistedSubagents(
  entries: readonly SessionEntry[],
): Array<{ toolCallId: ToolCallId; details: DoneSubagentSessionEntry }> {
  const persisted: Array<{ toolCallId: ToolCallId; details: DoneSubagentSessionEntry }> = [];
  for (const entry of entries) {
    if (
      entry.type === "message" &&
      entry.message.role === "toolResult" &&
      entry.message.toolName === "subagent" &&
      !entry.message.isError
    ) {
      const details: unknown = entry.message.details;
      if (isDoneSubagentSessionEntry(details)) {
        const normalizedConfig = normalizeSubagentConfig(details.config);
        if (normalizedConfig) {
          persisted.push({
            toolCallId: entry.message.toolCallId,
            details: { ...details, config: normalizedConfig },
          });
        }
      }
    }
  }
  return persisted;
}

function isDoneSubagentSessionEntry(value: unknown): value is DoneSubagentSessionEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<DoneSubagentSessionEntry>;
  return (
    candidate.status === "done" &&
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.config === "object" &&
    candidate.config !== null
  );
}
