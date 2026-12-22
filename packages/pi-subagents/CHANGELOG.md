# [@piotr-oles/pi-subagents-v2.0.1](https://github.com/piotr-oles/pi-extensions/compare/@piotr-oles/pi-subagents-v2.0.0...@piotr-oles/pi-subagents-v2.0.1) (2026-12-22)


### Bug Fixes

* **pi-subagents:** allow resuming errored subagents ([#87](https://github.com/piotr-oles/pi-extensions/issues/87)) ([ff1562f](https://github.com/piotr-oles/pi-extensions/commit/ff1562fb087adc3195c409491c4513a3f21a03ab))

# [@piotr-oles/pi-subagents-v2.0.0](https://github.com/piotr-oles/pi-extensions/compare/@piotr-oles/pi-subagents-v1.3.1...@piotr-oles/pi-subagents-v2.0.0) (2026-12-15)


* feat(pi-subagents)!: align subagent format with Claude Code ([#86](https://github.com/piotr-oles/pi-extensions/issues/86)) ([2a8fd02](https://github.com/piotr-oles/pi-extensions/commit/2a8fd02dfda67d19924fc2a9bcbfa0c3cff76fc3))


### BREAKING CHANGES

* Subagent definitions now live in ~/.pi/agent/agents/ and .pi/agents/ and use Claude Code camelCase frontmatter fields (name, description, tools, disallowedTools, model, effort, maxTurns, graceTurns, skills, enabled). Legacy subagents/ directories and deprecated frontmatter keys (included_tools, included_skills, included_subagents, thinking, max_turns, grace_turns) are no longer loaded; a startup warning and /migrate-pi-subagents command are registered when outdated files are detected.

# [@piotr-oles/pi-subagents-v1.3.1](https://github.com/piotr-oles/pi-extensions/compare/@piotr-oles/pi-subagents-v1.3.0...@piotr-oles/pi-subagents-v1.3.1) (2026-12-15)


### Bug Fixes

* **pi-subagents:** resume persisted subagents across session reloads ([#85](https://github.com/piotr-oles/pi-extensions/issues/85)) ([ba55810](https://github.com/piotr-oles/pi-extensions/commit/ba558108ae766de204f95dcd5cfe9f60621ed16b))

# [@piotr-oles/pi-subagents-v1.3.0](https://github.com/piotr-oles/pi-extensions/compare/@piotr-oles/pi-subagents-v1.2.0...@piotr-oles/pi-subagents-v1.3.0) (2026-12-07)


### Features

* **pi-subagents:** show prompt and reply token estimates ([dfd2873](https://github.com/piotr-oles/pi-extensions/commit/dfd2873e35c8708255b5f08e9e26d329d621d156))

# [@piotr-oles/pi-subagents-v1.2.0](https://github.com/piotr-oles/pi-extensions/compare/@piotr-oles/pi-subagents-v1.1.0...@piotr-oles/pi-subagents-v1.2.0) (2026-12-07)


### Features

* **pi-subagents:** include subagent usage in session totals ([2082c26](https://github.com/piotr-oles/pi-extensions/commit/2082c26fae8c27d943bedd856ac5693dd4385303))
* **pi-subagents:** render usage on done subagent ([b7174cc](https://github.com/piotr-oles/pi-extensions/commit/b7174cc6d25c8f4248163f5affb1a55da070c8b9))

# [@piotr-oles/pi-subagents-v1.1.0](https://github.com/piotr-oles/pi-extensions/compare/@piotr-oles/pi-subagents-v1.0.5...@piotr-oles/pi-subagents-v1.1.0) (2026-12-07)


### Features

* **pi-subagents:** upgrade @earendil-works/pi-coding-agent to 1.8.0 ([99f1881](https://github.com/piotr-oles/pi-extensions/commit/99f1881cc1adca3dedeee70f0de47af1c5ddbd1e))

# [@piotr-oles/pi-subagents-v1.0.5](https://github.com/piotr-oles/pi-extensions/compare/@piotr-oles/pi-subagents-v1.0.4...@piotr-oles/pi-subagents-v1.0.5) (2026-11-21)


### Bug Fixes

* **pi-subagents:** preserve background on truncation dots ([#80](https://github.com/piotr-oles/pi-extensions/issues/80)) ([cf43fbf](https://github.com/piotr-oles/pi-extensions/commit/cf43fbfb5fae802a2c1a3d25a874c21affd0566c))

# [@piotr-oles/pi-subagents-v1.0.4](https://github.com/piotr-oles/pi-extensions/compare/@piotr-oles/pi-subagents-v1.0.3...@piotr-oles/pi-subagents-v1.0.4) (2026-09-29)


### Bug Fixes

* **pi-subagents:** handle empty id string ([09ace4b](https://github.com/piotr-oles/pi-extensions/commit/09ace4bf4dced629e3dd46c778879386d3af3085))

# [@piotr-oles/pi-subagents-v1.0.3](https://github.com/piotr-oles/pi-extensions/compare/@piotr-oles/pi-subagents-v1.0.2...@piotr-oles/pi-subagents-v1.0.3) (2026-09-28)


### Bug Fixes

* **pi-subagents:** propagate provider errors ([ed6ea44](https://github.com/piotr-oles/pi-extensions/commit/ed6ea445e723e7833e2eac75e7a1334f0ef2e3af))

# @piotr-oles/pi-subagents

## 0.2.0

### Minor Changes

- dcd3655: initial release
