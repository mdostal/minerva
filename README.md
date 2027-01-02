<img src="assets/icon.svg" width="64" height="64" align="right" alt="Minerva">

# Minerva

<!-- shared:tagline -->
> Turns an idea into a spec and a plan, headless. Free & open source.
<!-- /shared:tagline -->
<!-- shared:byline -->
Built by [Mathew Dostal](https://mdostal.com) — fractional CTO, Dostal Technology.
<!-- /shared:byline -->

**A headless engine for interactive tools.** Minerva drives an interactive tool one turn at a
time in an isolated git workspace. When the tool needs an answer, Minerva parks the run on disk and
exits. When the answer arrives, from a person or an agent, minutes or days later, it resumes the run
from disk. The result is an epic with dependency-tracked stories.

The tool is **semi-agnostic**. Out of the box Minerva drives [plugin-hive](https://firefly-events.github.io/plugin-hive/)'s
`kickoff` + `plan`: that is the batteries-included **default**, not a requirement. Any tool that fits
a small descriptor and turn contract can take its place, including a plain shell program. That
contract still assumes a run ends in a plan and parks only on questions. See
[Integrations](mkdocs_docs/integrations.md) for the contract, a worked non-plugin-hive example, and what Minerva
deliberately does not do.

**Documentation:** <https://mdostal.github.io/minerva/docs/> has the quickstart, the CLI and MCP
reference, and [Process & Design](https://mdostal.github.io/minerva/docs/process/), the brief, PRD,
decisions and epics Minerva was built from. The site is rebuilt on every push to `main`.

Minerva is named for the Roman goddess of wisdom and strategic planning. Inside the Pantheon it is
the planner: questions go to the decision surface, and the approved epic is handed to **Auriga**
(routing) and **Vulcan** (provisioning). None of them is needed to run it.

## Get your agent using it in one command

**Permission mode:** Minerva runs Claude with `bypassPermissions`, which skips Claude permission prompts during planning. Only use it with repositories and tools you trust.

```bash
curl -fsSL https://mdostal.github.io/minerva/install.sh | bash
```

Keeps a persistent source checkout under `~/.minerva/cli`, installs its dependencies, and places
a launcher in npm’s global bin directory (which must be writable and on `PATH`). Set
`MINERVA_BIN_DIR` to use another writable directory already on `PATH`. Re-running creates a new
checkout and preserves previous ones. To uninstall, remove the `minerva` launcher and retained
checkouts, and remove Minerva from your agent’s MCP configuration.

Installs the CLI, wires the MCP server into whatever AI coding agent CLIs are already on the
machine (Claude Code, Codex CLI today), and drops in the `minerva-plan` usage skill — so an agent
gets the full startRun → read questions → answer (or park and get woken) → repeat interaction pattern immediately, not just a raw
tool list. Already have Minerva installed? Just run `minerva agent init` — same thing, idempotent,
safe to re-run any time (e.g. after installing a new harness). `minerva agent status` shows what's
currently wired without changing anything. `--harness claude` / `--harness codex` narrows either
subcommand to just one harness.

Minerva has no interactive UI of its own (the one thing it renders is the read-only `minerva report --html` file, described below) — this is the "top and forward" entry point for any agent or harness
that needs to drive it. No MCP-aware caller? Skip straight to the [Quickstart](#quickstart) below;
the identical 8 methods are also a plain JSON-over-stdio subprocess ABI.

## What & why

Planning used to mean a human hand-running `/hive:kickoff` and `/hive:plan` in a terminal, one
idea at a time. Minerva exists to make that step a **service you can drive from anywhere**: feed
it an idea over a stable subprocess ABI, and it drives plugin-hive's kickoff+plan skills against
an isolated per-run git workspace, surfaces exactly the questions that need answers, and returns
the finished spec.

Splitting the planner out of the terminal is what lets you **feed many ideas at once** — each idea
gets its own Minerva run and its own decision thread, in parallel, instead of a serial per-idea
terminal session. Auriga *routes and hands off* (it never plans). Vulcan *provisions repos*. The
decision surface is where a *human* answers. **Minerva is the engine that actually runs the
idea → plan loop.**

## Architecture

```mermaid
flowchart TB
    idea["idea"] --> auriga

    subgraph pantheon["Pantheon"]
        auriga["Auriga\n(routing / hand-off)"]
        minerva["Minerva\n(planner)"]
        surface["Delphi / Consus\n(human decision surface)"]
        vulcan["Vulcan\n(repo provisioning)"]
        swarm["execution swarm\n(execute -> review -> test -> ship)"]
    end

    auriga --> minerva
    minerva -->|questions| surface
    surface -->|answers| minerva
    minerva -->|approved epic + stories| vulcan
    minerva -->|hand to swarm| auriga --> swarm

    subgraph internals["Minerva internals"]
        direction TB
        cli["bin/minerva.ts — JSON-over-stdio ABI\n(fresh process per call)"]
        mcp["minerva mcp — MCP server\n(same dispatch(), alternate transport)"]
        dispatch["dispatch — capabilities · startRun\ngetQuestions · submitAnswers · getOutput\nresumeRun · resumeOnCause · getRunStatus · listRuns · abortRun"]
        engine["Kickoff+Plan engine\n(drives plugin-hive kickoff + plan)"]
        driver{"Driver\n(swappable via MINERVA_DRIVER)"}
        spawn["SpawnDriver — claude -p / --resume (default)"]
        forked["ForkedHiveDriver — real headless-question protocol\n(needs MINERVA_HIVE_PLUGIN_DIR until plugin-hive#341 ships)"]
        rm["Run Manager — per-run isolated git workspace\n(~/.minerva/runs, filesystem only)"]

        cli --> dispatch
        mcp --> dispatch
        dispatch --> engine --> driver
        driver --> spawn & forked
        engine --> rm
    end

    minerva -.runs.-> cli
```

Minerva's **public interface is the Pantheon subprocess ABI** itself: a JSON-over-stdio,
`{method, params}` → `{result}` / `{error}` envelope, wire-compatible with plugin-hive's
task-tracking adapter ABI (v1.0.0). Every call is a fresh process; run state persists on the
filesystem under `~/.minerva/runs`. There is **no daemon** — nothing advances a run on its own;
a run only moves when a caller invokes `submitAnswers` (or `resumeOnCause` for a time- or signal-parked run).

## How it fits

- **Host:** Pantheon's core host (a private repo) assembles the gods; Minerva is the planner
  slot. Minerva runs fine without it.
- **Substrate:** Minerva is built on [plugin-hive](https://firefly-events.github.io/plugin-hive/)'s
  `kickoff` + `plan` skills, invoked programmatically, and speaks
  [Multica](https://github.com/firefly-events/multica)'s adapter-ABI wire format.
- **Sibling gods:** it receives routed ideas from **Auriga**, surfaces questions to the
  **Delphi / Consus** decision surface, and hands its approved epic/stories to **Vulcan**
  (provision) and back to **Auriga** (dispatch to the execution swarm).

## Quickstart

Minerva is a subprocess: one JSON request in on stdin, one JSON response out on stdout, exit `0`
on `result` / `1` on `error`. No server to start.

Needs **Node.js >= 20.19**, `git`, and, for real planning runs, the [`claude` CLI](https://docs.anthropic.com/en/docs/claude-code) signed in
(Minerva drives it as a subprocess).

```bash
git clone https://github.com/mdostal/minerva.git && cd minerva
npm install   # the optional `pantheon-v2` dependency is private; if npm cannot fetch it, it is skipped

# Discover the ABI version
echo '{"method":"capabilities"}' | npx tsx bin/minerva.ts

# Start a run from an idea (returns a run_id)
echo '{"method":"startRun","params":{"idea":"add SSO to the billing app"}}' | npx tsx bin/minerva.ts

# Pull the pending questions for a run
echo '{"method":"getQuestions","params":{"run_id":"<run_id>","channel":"human"}}' | npx tsx bin/minerva.ts

# Answer a question and continue
echo '{"method":"submitAnswers","params":{"run_id":"<run_id>","channel":"human","answers":[{"question_id":"<id>","answer":"..."}]}}' | npx tsx bin/minerva.ts

# Fetch the approved epic + stories once the run is complete
echo '{"method":"getOutput","params":{"run_id":"<run_id>"}}' | npx tsx bin/minerva.ts
```

Prefer a native tool over hand-rolled subprocess calls? `npx tsx bin/minerva.ts mcp` runs the
identical 8 methods as an MCP server (stdio transport) — the same thing `minerva agent init`
registers automatically. See [Get your agent using it in one command](#get-your-agent-using-it-in-one-command)
above.

Other methods: `getRunStatus`, `listRuns`, `abortRun`. Useful env vars:

| Var | Purpose | Default |
| --- | --- | --- |
| `MINERVA_DRIVER` | Driver selection: `spawn` or `forked` | `spawn` |
| `MINERVA_DRIVE_MODEL` | Model used to drive a turn | `claude-haiku-4-5-20251001` |
| `MINERVA_TURN_TIMEOUT_MS` | Per-turn ceiling | `600000` (10 min) |
| `MINERVA_HOME` | Run-state root | `~/.minerva` |
| `MINERVA_DRIVE_PROMPT` | First-turn prompt for the default plugin-hive tool; `{idea}` is replaced with the idea. Old name `MINERVA_TEST_DRIVE_PROMPT` still works. A `tool` descriptor passed to `startRun` wins (see `docs/abi.md`) | `/plugin-hive:plan {idea} --skip-sign-off --lite` |
| `MINERVA_BASE_BRANCH` | Branch run worktrees are cut from and (with git side effects on) plans are pushed to, unless the `tool` descriptor sets `base_branch` | `dev` |
| `PANTHEON_API_URL` | Pantheon core-api base URL (route select + backlog); exported by the Pantheon runtime | unset |
| `PANTHEON_CORE_API_URL` / `MINERVA_PANTHEON_CORE_API_URL` | Overrides for the core-api base URL. Precedence: `MINERVA_PANTHEON_CORE_API_URL` > `PANTHEON_CORE_API_URL` > `PANTHEON_API_URL` | unset |
| `MINERVA_OPERATOR_TOKEN_TAGS` | Portunus tag selector of Minerva's own caller token. Every core-api write (route select, backlog writes) sends it as `x-pantheon-operator-token`, injected via `POST /api/secrets/inject` and cached for 60s; when it can't be resolved the write goes out without it and the reason is logged once. Never the operator token: a selector with `kind=operator-token` (or one that isn't `key=value,...`) is refused, logged once, and nothing is injected | `provider=pantheon,kind=caller-token,caller=runtime-agent` |
| `PANTHEON_SECRETS_SHARED_DIR` | Secrets dir core-api injects the caller token into: in Pantheon, the runtime's own dir (e.g. `/pantheon-secrets/multica-runtime`). The inject is skipped when it doesn't exist | `/pantheon-secrets` |
| `MINERVA_OPERATOR_TOKEN_INJECT` | `off` skips the caller-token inject (the test suite sets it so tests never ask a live core-api for a secret) | unset |
| `MINERVA_CLAUDE_TOKEN_TAGS` | Portunus tag selector of the Claude credential handed to spawned `claude` children when neither `CLAUDE_CODE_OAUTH_TOKEN` nor `~/.zshrc` provides one (PANT-1169). Injected via `POST /api/secrets/inject` once per process, read, deleted; the value goes only into the child's env. Unresolvable: the child spawns as before and the reason is logged once | `$MULTICA_RUNTIME_CLAUDE_TOKEN_TAGS`, else `provider=anthropic,project=ffevents` |
| `MINERVA_CLAUDE_CREDENTIAL_INJECT` | `off` skips the Claude credential inject (the test suite sets it) | unset |
| `MINERVA_GIT_SIDE_EFFECTS` | The one switch for git network side effects. `off`: Minerva never clones, fetches, commits or pushes; `target_repo` must be a local path to an existing checkout, and the finished run reports the plan files it wrote and their branch (`plan_artifacts`) for the caller to commit and push. `on`: Minerva clones a slug/URL target on demand, commits the plan and pushes it. Any other value is an error | `off` when a Pantheon core-api URL is set (`PANTHEON_API_URL` and its overrides), otherwise `on` |
| `MINERVA_RUN_EVENTS` | `off` stops the terminal-run event (PANT-2086). Otherwise, when a run completes or is aborted and a Pantheon core-api URL is set, Minerva makes one `POST /api/gods/minerva/run-events` (`schema_version: 1`: status, `duration_ms`, question and escalation counts, and `kpis` `turns`, `escalations`, `auto_resolutions`, `time_to_spec_ms`) with its caller token; core-api forwards it to Argus. One attempt, 5 s timeout, no retry; the outcome is kept on the run record as `run_event` and a failure is logged without changing the run. No core-api URL: nothing is sent (the test suite also sets `off`) | unset |
| `MINERVA_PANTHEON_ADAPTER` | `on` or `off` overrides whether `minerva-plan --ticket` parks onto its Pantheon ticket (PANT-705). Unset: on only when a core-api URL is set and `GET /api/plugins/minerva` reports the plugin enabled; then an exit-2 park posts its questions to `POST /api/feed/questions` on the ticket, and a rerun resumes the run once the answers are submitted | unset |
| `MINERVA_GIT_CLONE_PROTOCOL` | Clone protocol for a bare `owner/repo` `target_repo` slug: `https` or `ssh`. Explicit URLs are used as given. Only used when git side effects are on | `https` |
| `MINERVA_REPO_CHECKOUT_BASE` | Where a slug/URL `target_repo` is cloned on demand (`<base>/<repo>`) when git side effects are on. Blank is treated as unset | `$MINERVA_HOME/repos` (`~/.minerva/repos`) |
| `MINERVA_SEED_REPO` | Opt-in seed for greenfield runs: a local git repo that a run with no resolved target repo is cut from as a worktree. Unset, such a run starts from a fresh empty git repo (`git init`) in its own workspace. Set but missing: `startRun` fails with `VALIDATION_FAILED` | unset |
| `HIVE_PLAN_AGNOSTIC_CLI` | Path to plugin-hive's `hive/agnostic/plan-agnostic.mjs`, the planner CLI used when planning is routed to a non-Claude runtime. Unset, Minerva looks in the installed plugin (`~/.claude/plugins/plugin-hive/`, then the newest `~/.claude/plugins/cache/plugin-hive/plugin-hive/<version>/`). When neither resolves (or the variable names a missing file), resolution fails with a `agnostic_plan_cli_unresolved` warning on stderr that names this variable, and the run plans with the built-in Claude driver | unset |

```bash
npm test          # tsx --test, TDD suite across src/ + bin/
npm run typecheck # tsc --noEmit
npm run ci        # test + typecheck + contract suite — the authoritative gate, run locally before every merge
npm run test:hermetic  # npm test behind a tripwire `claude` that fails if the real CLI is called
npm run test:contract  # pantheon-v2's shared interaction-lifecycle suite (skips if the private dep is absent)
```

Tests use a stub `claude` (`bin/stub-claude.ts`) by default and never make real model calls. Set
`MINERVA_TEST_REAL_CLAUDE=1` for live integration against the real CLI (the plugin-hive-fork tests
additionally need `MINERVA_HIVE_PLUGIN_DIR`). CI enforces the typecheck through `npm run build`.

## Park and continue a run

A headless `minerva-plan` call that exits 2 prints the bundle location. Use
`minerva park --run UUID` to export a waiting run manually. The bundle includes
the transcript, questions, plan state and workspace reference. The workspace
branch is pushed only when git side effects are on (`MINERVA_GIT_SIDE_EFFECTS`);
with them off the bundle is resumable on the host that parked it.

```bash
minerva pending --json
minerva answer --run UUID --question QUESTION_ID --channel human --answer 'Use SQLite'
minerva answer --run UUID --answers-file answers.json   # a batch: {"answers":[{"question_id":"q-2","answer":"..."}]}
minerva questions --run UUID                            # the open set with each question's latest draft
minerva edit --run UUID --question QUESTION_ID --channel human --path notes.md --file notes.md
minerva submit --run UUID
```

Copy the bundle to another host and run `minerva submit --bundle DIRECTORY`.
You can enter answers without a plugin by adding an `answer:` value to the
matching entry under `pending:` in the bundle's `questions.yaml`. Keep the
question ID and channel as recorded. To continue with one immediate answer, use
`minerva resume --bundle DIRECTORY --question QUESTION_ID --answer 'Use SQLite'`.
Repeat `--answer` for a multi-select question, or use `--answer-file` to read a text answer.

The destination needs access to the bundle's workspace remote and a compatible
driver. Minerva tries the saved session and can reconstruct the prompt from the
bundle when the session is missing. The JSON board feed lists waiting runs by
default. Add `--all` for every run in the current `MINERVA_HOME`.

### Park on a Pantheon ticket

Under Pantheon, `minerva-plan --ticket ID` parks onto its own ticket instead of leaving the
questions in a bundle for someone to find. When the plan exits 2, Minerva posts the pending
questions to `POST /api/feed/questions` on that ticket, with `run_ref {runner: "minerva-plan",
run_id}`. Answer and submit them from any answer surface, then run the same `minerva-plan --ticket
ID` again. It reads the ticket, stages every answer on the run and resumes it once through `minerva
submit`. Before the submit it exits 2 again without running anything; after the run has resumed it
reports `already_resumed` and plans nothing new. The adapter calls only the plugin and feed routes,
so an answer never opens a planning seed.

The adapter is on when a core-api URL is set and `GET /api/plugins/minerva` reports the plugin
enabled; Pantheon switches it with its plugin lifecycle (`POST /api/plugins/minerva/enable` /
`disable`). No core-api URL, a 404, a disabled plugin or an unreachable core-api leave parking as
described above. `MINERVA_PANTHEON_ADAPTER=on|off` overrides the lookup on one host.

Where the resume runs:

- On the host that parked, with the park unpushed (git side effects off, the Pantheon default), the
  run resumes in place.
- On any other instance, the park must have been pushed (`MINERVA_GIT_SIDE_EFFECTS=on` when it
  parked) and the bundle must be readable there: `$MINERVA_HOME/parked/<run_id>`, or pass
  `--park-bundle DIRECTORY`. The resuming host needs git side effects on to clone the workspace.

## See an instance's state: `minerva report`

Minerva keeps everything on disk under `MINERVA_HOME`, with no daemon. `minerva report` reads that
home and prints the whole instance in one view, without a network connection or Pantheon:

- **Instance**: home, host, CLI version, default driver, and the drivers, runtimes and lanes runs actually used.
- **Runs by state**, with each parked run listed separately: run id, age, driver, its open questions, and the exact command that would resume it.
- **Stuck runs**: an `in_progress` run whose run directory has not changed for longer than
  `--stale-hours` (default 6) is reported as `stuck`, not as running. The report gives the reason:
  Minerva only advances inside a `startRun`/`submitAnswers` call, so a run idle that long almost
  always means the process driving it died mid-turn.
- **Disk**: workspaces on disk and their size, set against cleanup-ledger entries. Minerva never
  deletes a workspace (AD-4); the report is where that choice shows up.
- **Needs attention**: unanswered questions, stuck runs, open runs with neither a session nor a
  transcript to replay, unreadable run records, and cleanup signals nothing has acted on.

```bash
minerva report                       # human view
minerva report --output json         # the same facts as one JSON object
minerva report --html > report.html  # single self-contained HTML file: a verdict, then parked and stuck runs, disk, instance
```

The report is strictly read-only: it never writes, moves or deletes anything, and doesn't create
`MINERVA_HOME` if it is missing. The JSON shape is documented in the
[ABI reference](mkdocs_docs/abi-reference.md#the-minerva-report-command).

## Answer a plugin-hive skill from Pantheon: `minerva hive-bridge`

A plugin-hive skill run headless stops when it needs an answer and leaves a question envelope under
`.pHive/questions/`. `minerva hive-bridge` posts that envelope's questions to the run's ticket
through core-api (`POST /api/feed/questions`), so they can be answered from any answer surface. When
the answers are submitted, `resume` writes them onto the envelope and re-runs the skill's original
prompt once. The skill picks up from its own files, with no provider session to keep alive.

```bash
minerva hive-bridge start  --ticket PANT-1255 --cwd /work/repo --prompt "/hive:kickoff plan the widget"
minerva hive-bridge resume --ticket PANT-1255 --cwd /work/repo   # after the ticket's questions are submitted
minerva hive-bridge status --ticket PANT-1255 --cwd /work/repo
```

Running `resume` twice for the same answers runs the skill only once. The bridge calls only the
feed's question routes, so an answer never creates a planning seed. It needs `PANTHEON_API_URL`, and
`MINERVA_HIVE_PLUGIN_DIR` until plugin-hive#341 ships. Details are in the
[ABI reference](mkdocs_docs/abi-reference.md#starthivebridge).

## Status

**Working (wip).** The subprocess ABI, the MCP server, the kickoff+plan engine, per-run isolated
workspaces, and both drivers (`SpawnDriver`, `ForkedHiveDriver`) are real
and covered by a TDD suite. `ForkedHiveDriver`'s one open gap is external, not internal: its
production path needs `firefly-events/plugin-hive#341` (or its `hive-workshop` port) to actually
merge upstream — until then, set `MINERVA_HIVE_PLUGIN_DIR` at a local `plugin-hive-fork` checkout
to use `MINERVA_DRIVER=forked` (see `docs/decisions/002-pr341-production-dependency.md`). See
[VISION.md](./VISION.md) for the trajectory.

---

_Discipline: TypeScript default over the Pantheon subprocess ABI (interchangeable, any-language);
named → interfaced → full TDD → locked; `npm run ci` is the authoritative gate — GitHub Actions
(`.github/workflows/ci.yml`, `promote.yml`) layer shared cross-repo scaffolding on top, not a
replacement for it._

## License

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 Mathew Dostal.

<!-- shared:support -->
## Support this project

Free and open source, always. A few ways to help — or just say hi:

- **Use it, star it, file an issue.** Honestly the best support an open-source project can get. → [this project](https://github.com/mdostal/minerva)
- **Hire me.** I do fractional-CTO and consulting work — fixing and scaling tech stacks. → [mdostal.com/contact](https://mdostal.com/contact)
- **[Buy me a coffee](https://www.buymeacoffee.com/mdostal)** if it saved you time.
- **More tools like this** → [tools.mdostal.com](https://tools.mdostal.com)
- **Life outside the terminal** → [life.mdostal.com](https://life.mdostal.com)
- **What we're building at Firefly Events** — event discovery, 8,000+ events/day from 7+ sources → [ff.events](https://ff.events)

Always up for a conversation if any of it's useful to you.
<!-- /shared:support -->
