import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { showSubagentTemplatesMenu as showSubagentTemplates } from "./commands/subagent-templates-menu.js";
import { readSubagentConfig, type SubagentConfig } from "./domain/subagent-config.js";
import { SubagentInstancesManager } from "./domain/subagent-instances-manager.js";
import { buildModelKey } from "./domain/subagent-model.js";
import { SubagentTemplatesManager } from "./domain/subagent-templates-manager.js";
import { SubagentUsageForwarder } from "./domain/subagent-usage-forwarder.js";
import { getMaxConcurrent, registerFlags } from "./flags.js";
import {
  formatMigrationConfirmMessage,
  formatMigrationSummary,
  formatOutdatedWarning,
  MIGRATE_COMMAND_NAME,
  migrateOutdatedSubagents,
} from "./migration.js";
import { updateAgentSystemPropmt, updateSubagentSystemPrompt } from "./system-prompt.js";
import { createSubagentTool } from "./tools/subagent-tool.js";

export default async function piSubagents(pi: ExtensionAPI): Promise<void> {
  registerFlags(pi);

  const templatesManager = new SubagentTemplatesManager(process.cwd());
  await templatesManager.reload();
  const usageForwarder = new SubagentUsageForwarder((record) => pi.appendUsage(record));
  const instanceManager = new SubagentInstancesManager(getMaxConcurrent(pi), {
    usageForwarder,
  });

  pi.registerTool(createSubagentTool({ pi, instanceManager, templatesManager }));

  let migrateCommandRegistered = false;
  const ensureMigrateCommandRegistered = () => {
    if (migrateCommandRegistered) {
      return;
    }
    migrateCommandRegistered = true;
    pi.registerCommand(MIGRATE_COMMAND_NAME, {
      description: "Migrate outdated subagent definitions to the new agents/ format",
      handler: async (_args, ctx) => {
        await templatesManager.reload(ctx.cwd);
        const outdated = templatesManager.listOutdated();
        if (outdated.length === 0) {
          ctx.ui.notify("No outdated subagents found.", "info");
          return;
        }
        const confirmed = await ctx.ui.confirm(
          "Migrate outdated subagents?",
          formatMigrationConfirmMessage(outdated),
        );
        if (!confirmed) {
          ctx.ui.notify("Migration cancelled.", "info");
          return;
        }
        const report = await migrateOutdatedSubagents(outdated, {
          activeTools: pi.getActiveTools(),
        });
        await templatesManager.reload(ctx.cwd);
        ctx.ui.notify(
          formatMigrationSummary(report),
          report.skipped.length > 0 ? "warning" : "info",
        );
      },
    });
  };

  pi.registerCommand("subagent:templates", {
    description: "List available subagent templates",
    handler: async (_args, ctx) => {
      await showSubagentTemplates(ctx, templatesManager, ensureMigrateCommandRegistered);
    },
  });

  if (templatesManager.listOutdated().length > 0) {
    ensureMigrateCommandRegistered();
  }

  pi.on("session_start", async (_event, ctx) => {
    instanceManager.restore(ctx.sessionManager.getBranch());
    const config = readSubagentConfig(ctx);
    if (config) {
      await applySubagentConfig(pi, ctx, templatesManager, config);
      return;
    }
    await templatesManager.reload(ctx.cwd);
    const outdated = templatesManager.listOutdated();
    if (outdated.length > 0) {
      ensureMigrateCommandRegistered();
      if (ctx.hasUI) {
        ctx.ui.notify(formatOutdatedWarning(outdated), "warning");
      }
    }
  });

  pi.on("session_tree", (_event, ctx) => {
    instanceManager.restore(ctx.sessionManager.getBranch());
  });

  pi.on("session_shutdown", () => {
    usageForwarder.dispose();
  });

  pi.on("before_agent_start", async (event, ctx) => {
    await templatesManager.reload(ctx.cwd);

    const config = readSubagentConfig(ctx);

    if (config) {
      await applySubagentConfig(pi, ctx, templatesManager, config);
      const enabledTemplates = templatesManager.listEnabledTemplates();
      return {
        systemPrompt: updateSubagentSystemPrompt(
          event.systemPrompt,
          enabledTemplates,
          config.template,
        ),
      };
    }

    const enabledTemplates = templatesManager.listEnabledTemplates();
    if (enabledTemplates.length === 0) {
      return undefined;
    }
    return {
      systemPrompt: updateAgentSystemPropmt(event.systemPrompt, enabledTemplates),
    };
  });
}

async function applySubagentConfig(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  templatesManager: SubagentTemplatesManager,
  config: SubagentConfig,
): Promise<void> {
  const currentTools = pi.getActiveTools();
  const desiredTools = config.includedTools;
  if (!areSetsEqual(currentTools, desiredTools)) {
    pi.setActiveTools(desiredTools);
  }

  if (pi.getThinkingLevel() !== config.thinkingLevel) {
    pi.setThinkingLevel(config.thinkingLevel);
  }

  if (config.model) {
    const currentModelKey = ctx.model ? buildModelKey(ctx.model.provider, ctx.model.id) : undefined;
    if (currentModelKey !== config.model) {
      const models = ctx.modelRegistry.getAvailable();
      const model = models?.find(
        (m) => buildModelKey(m.provider, m.id) === config.model || m.id === config.model,
      );
      if (model) {
        await pi.setModel(model);
      }
    }
  }

  templatesManager.setEnabledTemplates(config.includedSubagents);
}

function areSetsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const setA = new Set(a);
  return b.every((item) => setA.has(item));
}
