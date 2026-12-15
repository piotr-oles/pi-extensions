import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { SubagentTemplate } from "../domain/subagent-template.js";
import type { SubagentTemplatesManager } from "../domain/subagent-templates-manager.js";
import { MIGRATE_COMMAND_NAME } from "../migration.js";
import { SubagentTemplatesComponent } from "./components/subagent-templates-component.js";

export async function showSubagentTemplatesMenu(
  ctx: ExtensionCommandContext,
  templatesManager: SubagentTemplatesManager,
  onOutdatedDetected?: () => void,
): Promise<SubagentTemplate | null> {
  await templatesManager.reload(ctx.cwd);
  const outdated = templatesManager.listOutdated();
  if (outdated.length > 0) {
    onOutdatedDetected?.();
  }
  const templates = templatesManager.listTemplates();

  if (!templates.length) {
    const hint =
      outdated.length > 0
        ? ` Found ${outdated.length} outdated file(s) — run /${MIGRATE_COMMAND_NAME} to migrate.`
        : "";
    ctx.ui.notify(
      `No subagents found in ~/.pi/agent/agents/ and .pi/agents/ directories.${hint}`,
      "warning",
    );
    return null;
  }

  return ctx.ui.custom<SubagentTemplate | null>((tui, theme, _kb, done) => {
    const menu = new SubagentTemplatesComponent(tui, theme, templates);
    menu.onClose = () => done(null);
    menu.onSelect = (template) => done(template);
    return menu;
  });
}
