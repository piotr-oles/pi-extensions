import type { TextContent } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import type { DoneSubagent } from "../domain/instance/done-subagent.js";
import { readSubagentConfig } from "../domain/subagent-config.js";
import type { SubagentInstancesManager } from "../domain/subagent-instances-manager.js";
import type { SubagentTemplatesManager } from "../domain/subagent-templates-manager.js";
import type { SubagentSessionEntry } from "../domain/types.js";
import { throttle } from "../throttle.js";
import { SubagentToolCallComponent } from "./components/subagent-tool-call-component.js";
import { SubagentToolResultComponent } from "./components/subagent-tool-result-component.js";
import { SubagentToolParams } from "./types.js";

export interface SubagentToolDeps {
  pi: ExtensionAPI;
  instanceManager: SubagentInstancesManager;
  templatesManager: SubagentTemplatesManager;
}

export function createSubagentTool(deps: SubagentToolDeps) {
  const { pi, instanceManager, templatesManager } = deps;

  return defineTool<typeof SubagentToolParams, SubagentSessionEntry>({
    name: "subagent",
    label: "Subagent",
    description: `Spawn a specialized subagent to handle a task autonomously.`,
    promptGuidelines: [
      "Use subagent tool to delegate self-contained tasks that don't require back-and-forth.",
      "If asked to spawn multiple subagents, spawn all of them in the same turn, as they will block next turn until done.",
      "Resume any stopped subagent (completed, failed, cancelled, or turn-limited) by passing its returned id.",
      "If user ask you to build/modify subagent, you can find definitions in `~/.pi/agent/agents` and `.pi/agents`.",
    ],
    parameters: SubagentToolParams,
    executionMode: "parallel",
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const availableTools = pi.getActiveTools();
      const id = typeof params.id === "string" && params.id !== "" ? params.id : undefined;
      const onUpdateThrottled = onUpdate ? throttle(onUpdate, 500) : undefined;

      let promise: Promise<DoneSubagent>;

      if (id) {
        promise = instanceManager.followUp({
          id,
          ctx,
          prompt: params.prompt,
          description: params.description,
          signal,
          onUpdate: (instance) => {
            onUpdateThrottled?.({ content: [], details: instance.toEntry() });
          },
        });
      } else {
        const generatedId = instanceManager.id(toolCallId);
        const template = templatesManager.getTemplate(params.name);
        if (!template) {
          const availableSubagents = templatesManager
            .listEnabledTemplates()
            .map((template) => template.name)
            .join(", ");
          throw new Error(
            `Subagent ${params.name} is not defined. Available subagents: ${availableSubagents}.`,
          );
        }
        const parentDepth = readSubagentConfig(ctx)?.depth ?? 0;
        promise = instanceManager.spawn({
          id: generatedId,
          ctx,
          template,
          prompt: params.prompt,
          description: params.description,
          parentThinkingLevel: pi.getThinkingLevel(),
          parentDepth,
          availableTools,
          signal,
          onUpdate: (instance) => {
            onUpdateThrottled?.({ content: [], details: instance.toEntry() });
          },
        });
      }

      ctx.ui.setWorkingIndicator({ frames: [ctx.ui.theme.fg("dim", "●")] });
      ctx.ui.setWorkingMessage("Waiting for subagents");

      let done: DoneSubagent;
      try {
        done = await promise;
      } finally {
        if (!instanceManager.isRunning()) {
          ctx.ui.setWorkingIndicator();
          ctx.ui.setWorkingMessage();
        }
      }

      return {
        content: buildSubagentResponse(done),
        details: done.toEntry(),
        ...(done.result.status === "error" ? { isError: true } : {}),
      };
    },
    /** Custom rendering for tool call display */
    renderCall(params, theme, context): Component {
      const resolvedParams =
        params.id || context.isPartial
          ? params
          : { ...params, id: instanceManager.id(context.toolCallId) };
      if (!(context.lastComponent instanceof SubagentToolCallComponent)) {
        return new SubagentToolCallComponent(resolvedParams, theme, context.expanded);
      }
      context.lastComponent.update(resolvedParams, theme, context.expanded);
      return context.lastComponent;
    },
    /** Custom rendering for tool result display */
    renderResult(result, _options, theme, context): Component {
      if (context.isError && !isSubagentSessionEntry(result.details)) {
        if (context.lastComponent instanceof SubagentToolResultComponent) {
          context.lastComponent.dispose();
        }
        const error = result.content[0];
        return new Text(error.type === "text" ? error.text : "", 0, 0);
      }
      if (!(context.lastComponent instanceof SubagentToolResultComponent)) {
        return new SubagentToolResultComponent(
          result.details,
          theme,
          context.expanded,
          context.invalidate,
        );
      }
      context.lastComponent.update(result.details, theme, context.expanded, context.invalidate);
      return context.lastComponent;
    },
  });
}

function isSubagentSessionEntry(value: unknown): value is SubagentSessionEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "status" in value &&
    (value.status === "queued" || value.status === "running" || value.status === "done")
  );
}

function buildSubagentResponse(done: DoneSubagent): TextContent[] {
  const subagent = `Subagent "${done.name}" with id ${done.id}`;
  const resumeHint = `Resume with id "${done.id}" to continue from its saved session.`;

  switch (done.result.status) {
    case "completed":
      return [
        {
          type: "text",
          text: done.result.steered
            ? `${subagent} completed but had to finish earlier due to imposed limits. Its results might be partial.`
            : `${subagent} completed.`,
        },
        {
          type: "text",
          text: done.result.message || "No result.",
        },
      ];
    case "aborted":
      return [
        {
          type: "text",
          text: `${subagent} cancelled by the user. ${resumeHint}`,
        },
      ];
    case "error":
      return [
        {
          type: "text",
          text: [
            `${subagent} failed.`,
            `Error: ${done.result.error || "unknown"}`,
            resumeHint,
          ].join("\n"),
        },
      ];
    case "exceeded_limit": {
      switch (done.result.limit.type) {
        case "turns":
          return [
            {
              type: "text",
              text: `${subagent} exceeded turns limit and did not respond after asking to wrap up. ${resumeHint}`,
            },
          ];
      }
    }
  }
}
