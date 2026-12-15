import {
  DefaultResourceLoader,
  getAgentDir,
  type PromptTemplate,
  type ResourceDiagnostic,
} from "@earendil-works/pi-coding-agent";
import type { SubagentConfig } from "./subagent-config.js";

export class SubagentResourceLoader extends DefaultResourceLoader {
  constructor(
    cwd: string,
    private readonly config: SubagentConfig,
  ) {
    super({
      cwd,
      agentDir: getAgentDir(),
    });
  }

  override getSkills() {
    const { skills, diagnostics } = super.getSkills();
    const templateSkills = this.config.template.skills;
    if (templateSkills !== undefined) {
      const allowedSkills = new Set(templateSkills.map((s) => s.toLowerCase()));
      const filteredSkills = skills.filter((skill) => allowedSkills.has(skill.name.toLowerCase()));
      return { skills: filteredSkills, diagnostics };
    }
    return { skills, diagnostics };
  }

  override getPrompts(): {
    prompts: PromptTemplate[];
    diagnostics: ResourceDiagnostic[];
  } {
    return {
      prompts: [],
      diagnostics: [],
    };
  }
}
