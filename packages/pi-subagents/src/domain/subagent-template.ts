import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export type SubagentSource = "project" | "global";

export type AllowedSubagents =
  | { readonly kind: "none" }
  | { readonly kind: "all" }
  | { readonly kind: "only"; readonly names: readonly string[] };

export type TemplateTools =
  | { readonly kind: "inherit" }
  | {
      readonly kind: "allowlist";
      readonly tools: readonly string[];
      readonly subagents: AllowedSubagents;
    };

export interface SubagentTemplate {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly tools: TemplateTools;
  readonly disallowedTools: readonly string[] | undefined;
  readonly skills: readonly string[] | undefined;
  readonly model: string | undefined;
  readonly effort: ThinkingLevel | undefined;
  readonly maxTurns: number | undefined;
  readonly graceTurns: number | undefined;
  readonly enabled: boolean;
  readonly source: SubagentSource;
  readonly filePath: string | undefined;
}
