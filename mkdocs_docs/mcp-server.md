# MCP Server

Minerva exposes all 8 ABI methods as **MCP (Model Context Protocol) tools** via a built-in MCP
server. Any MCP-aware caller — Claude Code, Codex CLI — can call `startRun`, `submitAnswers`,
etc. as native tools rather than hand-rolling subprocess invocations.

The MCP server is a thin adapter over the same `dispatch()` call as the subprocess ABI. Identical
result/error contract; identical semantics. No new business logic.

## Quick start: one-command onboarding

**Permission mode:** Minerva runs Claude with `bypassPermissions`, which skips Claude permission prompts during planning. Only use it with repositories and tools you trust.

```bash
# Install Minerva AND wire the MCP server into your agent CLIs in one step
curl -fsSL https://mdostal.github.io/minerva/install.sh | bash
```

This chains an install with `minerva agent init`, which:

- Detects installed harnesses (Claude Code, Codex CLI)
- Registers the MCP server with each detected harness
- Installs the `minerva-plan` usage skill to `~/.claude/skills/`

`--harness claude` or `--harness codex` narrows to just one harness.

## `minerva agent init`

Wire the MCP server into your installed agent CLIs:

```bash
minerva agent init
# Narrow to a single harness:
minerva agent init --harness claude
minerva agent init --harness codex
```

Idempotent and safe to re-run at any time (e.g. after installing a new harness).

## `minerva agent status`

Check what's currently wired without making changes:

```bash
minerva agent status
# Narrow to a single harness:
minerva agent status --harness claude
```

## `minerva mcp`

Start the MCP server directly (stdio transport):

```bash
npx tsx bin/minerva.ts mcp
# or, if installed globally:
minerva mcp
```

This is what `minerva agent init` registers with your harness. You can also run it manually
to test the MCP interface.

## Available MCP tools

Once wired, the following tools are available to your agent:

| Tool | ABI method |
|------|-----------|
| `capabilities` | `capabilities` |
| `startRun` | `startRun` |
| `getRunStatus` | `getRunStatus` |
| `listRuns` | `listRuns` |
| `getQuestions` | `getQuestions` |
| `submitAnswers` | `submitAnswers` |
| `parkRun` | `parkRun` |
| `stageAnswer` | `stageAnswer` |
| `stageAnswers` | `stageAnswers` |
| `stageEdit` | `stageEdit` |
| `submitStaged` | `submitStaged` |
| `resumeRun` | `resumeRun` |
| `listPending` | `listPending` |
| `getOutput` | `getOutput` |
| `abortRun` | `abortRun` |
| `getMetrics` | `getMetrics` |

Tool names are the ABI method names verbatim (`src/mcp-server.ts`); your harness may prefix them
with the server name, e.g. `mcp__minerva__startRun` in Claude Code.

Tool descriptions carry the no-autonomous-progress contract and agent/human channel semantics
so your calling agent understands the interaction pattern from the tool descriptions alone.

### Answering a whole question set

A parked run can hold several open questions at once (one **open question set**, sharing a
`set_id`). Over MCP, stage answers with `stageAnswers` as many times as you like, read the
current drafts back with `getQuestions` (each question carries `set_id`, `required` and
`draft`), then call `submitStaged` once. Only that call drives the run. The CLI offers the same
flow as `minerva answer --answers-file`, `minerva questions` and `minerva submit`; the
[ABI Reference](abi-reference.md#the-stage-and-submit-commands) has the file shape and examples.

## The `minerva-plan` skill

`minerva agent init` installs a `minerva-plan` usage skill into `~/.claude/skills/`. This skill
tells Claude Code the full `startRun → read questions → answer (or park and get woken) → repeat` interaction pattern — so the
agent gets the workflow right immediately, not just the raw tool list.

## How it runs (AD-1)

The MCP server is an **ephemeral stdio-piped child process per connection**, not a persistent
service. It respects the same "no daemon" invariant as the subprocess ABI. Nothing persists in
memory between tool calls; all run state lives on disk under `MINERVA_HOME`.

## See also

- [ABI Reference](abi-reference.md) — full parameter and response shapes
- [Quickstart](quickstart.md) — the core methods as direct subprocess calls
