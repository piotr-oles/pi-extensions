# pi-subagents

A [pi coding agent](https://github.com/earendil-works/pi) extension that lets the agent spawn specialized subagents — each running in its own isolated session with its own model, tools, and instructions.

## Install

```bash
pi install npm:@piotr-oles/pi-subagents
```

## Agent templates

Define agents as markdown files with YAML frontmatter. Two locations are supported:

| Location | Scope |
|---|---|
| `~/.pi/agent/agents/<file>.md` | Global — available in all projects |
| `.pi/agents/<file>.md` | Project — available in current project only |

A project template overrides a global template with the same frontmatter `name`. Files without a valid `name` and `description` are skipped (so documentation files such as `README.md` can live alongside templates).

**Example** `.pi/agents/coder.md`:

```markdown
---
name: coder
description: Specialist for writing and editing code
model: anthropic/claude-opus-4-5
effort: low
maxTurns: 30
tools:
  - bash
  - read
  - edit
  - write
---

You are an expert software engineer. Focus only on the assigned task.
Write clean, well-tested code. Do not ask for clarification — make reasonable assumptions.
```

**Frontmatter fields:**

| Field | Required | Type | Description |
|---|---|---|---|
| `name` | Yes | string | Unique identifier (max 256 chars, cannot start with `-` or contain `:`). |
| `description` | Yes | string | Short description explaining when to delegate to this subagent. |
| `model` | No | string | Model key/id (e.g. `anthropic/claude-haiku-4-5`) or `inherit`. Inherits parent model when omitted. |
| `effort` | No | string | Reasoning effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Inherits parent thinking level when omitted. |
| `maxTurns` | No | number | Hard turn limit. When reached, the subagent is steered to wrap up during grace turns. |
| `graceTurns` | No | number | Extra turns after `maxTurns` before force-stopping (default: `5`). |
| `tools` | No | array \| string | Allowed pi tool names (YAML array or CSV, case-insensitive). Omit to inherit all parent tools except `subagent`. Use `[]` for zero tools. Use `subagent(a, b)` to allow spawning specific subagents, or bare `subagent` for all enabled subagents. |
| `disallowedTools` | No | array \| string | Tools to deny (YAML array or CSV, case-insensitive). Applied before `tools`. |
| `skills` | No | array \| string | Skill names available to this subagent (YAML array or CSV). Omit to inherit all skills; use `[]` for no skills. |
| `enabled` | No | boolean | Set to `false` to disable this template without deleting the file (default: `true`). |

## Migration from legacy format

If legacy files exist in `~/.pi/agent/subagents/` or `.pi/subagents/`, or if files in `agents/` still use deprecated frontmatter keys (`included_tools`, `included_skills`, `included_subagents`, `thinking`, `max_turns`, `grace_turns`), the extension warns at session start and registers `/migrate-pi-subagents` to migrate them automatically after confirmation.

## Tools

### `subagent`

Spawns a subagent to handle a task, or follows up on a previously completed one.

| Parameter | Type | Description |
|---|---|---|
| `name` | string | Name of the agent template to use. Required for both spawn and follow-up. |
| `id` | string | ID of a done subagent to follow-up. Omit when spawning fresh. |
| `description` | string | Short description of the task (shown in UI). |
| `prompt` | string | Task prompt sent to the subagent. |

Blocks until the subagent completes and returns its result inline. To follow up on a finished subagent, call `subagent` again with the `id` returned in the previous result plus a new `prompt`.

## How it works

1. On `before_agent_start`, templates are reloaded from disk.
2. When `subagent` is called, the extension resolves the template, builds an `AgentConfig`, and starts an isolated pi session.
3. The subagent session inherits the parent's model registry and working directory but gets its own system prompt built from the template's instructions.
4. The `subagent` tool is excluded from subagent sessions unless `tools` includes `subagent` or `subagent(...)`. Nested spawning is capped at depth 3.
5. A concurrency queue limits how many agents run simultaneously; excess agents are queued and started as slots free up.

## Flags

```bash
pi --pi-subagents-max-concurrent 4    # max agents running at once (default: 4)
```

Or via environment variable:

```bash
PI_SUBAGENTS_MAX_CONCURRENT=2 pi
```

## `subagent:templates` command

Opens an interactive menu listing all loaded agent templates with their source (global `◦` / project `•`) and model. Run via the pi command palette.

## Development

```bash
npm install
npm test
npm run typecheck
npm run check
```

To test changes manually, pass the source entry point directly to pi:

```bash
pi -ne -e packages/pi-subagents/src/index.ts
```
