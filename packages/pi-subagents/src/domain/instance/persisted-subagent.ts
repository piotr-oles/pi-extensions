import { existsSync } from "node:fs";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { SubagentConfig } from "../subagent-config.js";
import type { DoneResult, DoneSubagentSessionEntry } from "./done-subagent.js";
import { QueuedSubagent } from "./queued-subagent.js";

export interface PersistedFollowUpParams {
  prompt: string;
  description: string;
  openSession: (sessionFile: string, config: SubagentConfig) => Promise<AgentSession>;
}

export class PersistedSubagent {
  readonly status = "persisted" as const;
  readonly result: DoneResult;
  readonly id: string;
  readonly prompt: string;
  readonly description: string;
  readonly config: SubagentConfig;
  readonly sessionFile: string | undefined;
  readonly startedAt: number | undefined;
  readonly doneAt: number;
  readonly duration: number;
  readonly turns: number;
  readonly cost: number;

  private readonly entry: DoneSubagentSessionEntry;

  get name(): string {
    return this.config.template.name;
  }

  constructor(entry: DoneSubagentSessionEntry) {
    this.entry = entry;
    this.result = entry.result;
    this.id = entry.id;
    this.prompt = entry.prompt;
    this.description = entry.description;
    this.config = entry.config;
    this.sessionFile = entry.sessionFile;
    this.startedAt = entry.startedAt;
    this.doneAt = entry.doneAt;
    this.duration = entry.duration;
    this.turns = entry.turns;
    this.cost = entry.cost ?? 0;
  }

  async followUp({
    prompt,
    description,
    openSession,
  }: PersistedFollowUpParams): Promise<QueuedSubagent> {
    if (!this.sessionFile || !existsSync(this.sessionFile)) {
      throw new Error(
        `Cannot resume subagent with id ${this.id}: session file not found (${this.sessionFile ?? "none"}).`,
      );
    }
    const session = await openSession(this.sessionFile, this.config);
    return new QueuedSubagent({
      id: this.id,
      prompt,
      description,
      config: this.config,
      session,
    });
  }

  toEntry(): DoneSubagentSessionEntry {
    return this.entry;
  }
}
