# Configuration

## Environment variables

| Variable | Purpose | Default |
|----------|---------|---------|
| `MINERVA_DRIVER` | Driver selection: `spawn` or `forked` | `spawn` |
| `MINERVA_DRIVE_MODEL` | Model used to drive a planning turn | `claude-haiku-4-5-20251001` |
| `MINERVA_TURN_TIMEOUT_MS` | Per-turn ceiling in milliseconds | `600000` (10 min) |
| `MINERVA_HOME` | Run-state root directory | `~/.minerva` |
| `MINERVA_GIT_EMAIL` | Author email on the commit Minerva makes when it commits a finished plan into the target repo | `minerva@users.noreply.github.com` |
| `MINERVA_GIT_NAME` | Author name on that commit | `minerva` |
| `PANTHEON_API_URL` | Pantheon core-api base URL, used for route selection (`/api/route/select`) and backlog reads/writes (`/api/backlog/issues`). The Pantheon runtime exports it. | unset |
| `PANTHEON_CORE_API_URL` | Overrides `PANTHEON_API_URL` | unset |
| `MINERVA_PANTHEON_CORE_API_URL` | Minerva-only override; wins over both of the above | unset |
| `MINERVA_PANTHEON_ROUTE_SELECT_URL` | Exact route-select URL; bypasses the core-api base URL for route selection only | unset |
| `MINERVA_OPERATOR_TOKEN_TAGS` | Portunus tag selector of Minerva's own caller token, sent as `x-pantheon-operator-token` on every core-api write (see [Pantheon caller token](#pantheon-caller-token)). Never the operator token. | `provider=pantheon,kind=caller-token,caller=runtime-agent` |
| `PANTHEON_SECRETS_SHARED_DIR` | Secrets dir core-api injects that token into; in Pantheon, the runtime's own dir | `/pantheon-secrets` |
| `MINERVA_OPERATOR_TOKEN_INJECT` | `off` skips the token inject (the test suite sets it) | unset |
| `MINERVA_CLAUDE_TOKEN_TAGS` | Portunus tag selector of the Claude credential handed to spawned `claude` children when neither `CLAUDE_CODE_OAUTH_TOKEN` nor `~/.zshrc` provides one (see [Claude credential for spawned children](#claude-credential-for-spawned-children)). Injected via `POST /api/secrets/inject` once per process, read, deleted; the value goes only into the child's env. Unresolvable: the child spawns as before and the reason is logged once | `$MULTICA_RUNTIME_CLAUDE_TOKEN_TAGS`, else `provider=anthropic,project=ffevents` |
| `MINERVA_CLAUDE_CREDENTIAL_INJECT` | `off` skips the Claude credential inject (the test suite sets it) | unset |
| `MINERVA_PLAN_DEFAULTS` | Path to a plan-defaults YAML/JSON config file | unset |
| `MINERVA_PLAN_DEFAULTS_MODE` | Quick mode switch: `off`, `agent`, or `auto` | `off` |
| `MINERVA_HIVE_PLUGIN_DIR` | Path to a local `plugin-hive-fork` checkout — required for `MINERVA_DRIVER=forked` until plugin-hive#341 merges | unset |
| `MINERVA_ALLOWED_TARGET_REPOS` | Comma-separated list of allowed `target_repo` values (slugs and/or absolute paths). Unset = no restriction. | unset |
| `MINERVA_GIT_SIDE_EFFECTS` | The one switch for git network side effects. `off`: Minerva never clones, fetches, commits or pushes; `target_repo` must be a local path to an existing checkout, and the finished run reports the plan files it wrote and their branch (`plan_artifacts`) for the caller to commit and push. `on`: Minerva clones a slug/URL target on demand, commits the plan and pushes it. Any other value is an error | `off` when a Pantheon core-api URL is set (`PANTHEON_API_URL` and its overrides), otherwise `on` |
| `MINERVA_RUN_EVENTS` | `off` stops the terminal-run event (PANT-2086). Otherwise, when a run completes or is aborted and a Pantheon core-api URL is set, Minerva makes one `POST /api/gods/minerva/run-events` (`schema_version: 1`: status, `duration_ms`, question and escalation counts, and `kpis` `turns`, `escalations`, `auto_resolutions`, `time_to_spec_ms`) with its caller token; core-api forwards it to Argus. One attempt, 5 s timeout, no retry; the outcome is kept on the run record as `run_event` and a failure is logged without changing the run. No core-api URL: nothing is sent (the test suite also sets `off`) | unset |
| `MINERVA_PANTHEON_ADAPTER` | `on` or `off` overrides whether `minerva-plan --ticket` parks onto its Pantheon ticket (PANT-705). Unset: on only when a core-api URL is set and `GET /api/plugins/minerva` reports the plugin enabled; then an exit-2 park posts its questions to `POST /api/feed/questions` on the ticket, and a rerun resumes the run once the answers are submitted | unset |
| `MINERVA_GIT_CLONE_PROTOCOL` | How a bare `owner/repo` `target_repo` slug is cloned: `https` (`https://github.com/<slug>.git`) or `ssh` (`git@github.com:<slug>.git`). Explicit URLs are always used as given. | `https` |
| `MINERVA_REPO_CHECKOUT_BASE` | Where a slug/URL `target_repo` is cloned on demand (`<base>/<repo>`) when git side effects are on. Blank is treated as unset | `$MINERVA_HOME/repos` (`~/.minerva/repos`) |
| `MINERVA_SEED_REPO` | Opt-in seed for greenfield runs: a local git repo that a run with no resolved target repo is cut from as a worktree. Unset, such a run starts from a fresh empty git repo (`git init`) in its own workspace. Set but missing: `startRun` fails with `VALIDATION_FAILED` | unset |
| `HIVE_PLAN_AGNOSTIC_CLI` | Path to plugin-hive's `hive/agnostic/plan-agnostic.mjs`, the planner CLI used when planning is routed to a non-Claude runtime. Unset, Minerva looks in the installed plugin (`~/.claude/plugins/plugin-hive/`, then the newest `~/.claude/plugins/cache/plugin-hive/plugin-hive/<version>/`). When neither resolves (or the variable names a missing file), resolution fails with a `agnostic_plan_cli_unresolved` warning on stderr that names this variable, and the run plans with the built-in Claude driver | unset |
| `MINERVA_PLAN_AGNOSTIC` | `off` disables routing planning to a non-Claude runtime | unset |
| `OPENCODE_BIN` | `opencode` binary the non-Claude planner runs through | `opencode` |
| `MINERVA_FALLBACK_CLI` | Fallback CLI command if Heimdall routing fails | unset |
| `MINERVA_FALLBACK_MODEL` | Fallback model if Heimdall routing fails (requires `MINERVA_FALLBACK_CLI`) | unset |

### Pantheon caller token

Pantheon's core-api guard refuses a write without a known token. Minerva runs as a dispatched
board agent in the Pantheon runtimes, so it sends that runtime's agent token: the `runtime-agent`
caller in Pantheon's `config/pantheon-callers.yaml`, whose route scope is what Minerva writes
(`POST /api/route/select` and the `/api/backlog/issues` writes in plan-runner). Before each write
(at most once a minute) Minerva asks core-api to inject the token selected by
`MINERVA_OPERATOR_TOKEN_TAGS` into `$PANTHEON_SECRETS_SHARED_DIR` (`POST /api/secrets/inject`),
reads the file, deletes it, and sends the value as `x-pantheon-operator-token`. The header name is
historical; it carries any token the guard knows.

Minerva never requests the operator token. A `MINERVA_OPERATOR_TOKEN_TAGS` carrying
`kind=operator-token` is refused with a warning on stderr and nothing is injected; there is no
fallback to it. A token that can't be resolved leaves the write unauthenticated, with the reason
logged once: core-api then answers 401 under `enforce`.

### Claude credential for spawned children

Every driver spawns the runtime CLI as a child process (`claude -p`, the agnostic
planner CLI). In Pantheon's Multica runtime the provider credential is injected into the agent's
own process only, so a child inherits none and answers `Not logged in`. Minerva builds each
child's env with this precedence: `CLAUDE_CODE_OAUTH_TOKEN` already set, then the token exported in
`~/.zshrc`, then a token it asks core-api to inject (`MINERVA_CLAUDE_TOKEN_TAGS`) into
`$PANTHEON_SECRETS_SHARED_DIR`. The file is deleted as soon as it is read; the value stays in memory
and goes only into the child's env, never into Minerva's own. Only a `claude` route asks for it.
When core-api or the secrets dir is missing (standalone use) nothing changes and the reason is
logged once; a failed inject is retried at most once a minute.

### Driver selection

```bash
# Default: spawn each turn as a claude -p / --resume subprocess
MINERVA_DRIVER=spawn

# Experimental: drive plugin-hive's headless-question protocol
# Requires MINERVA_HIVE_PLUGIN_DIR until plugin-hive#341 merges
MINERVA_DRIVER=forked
MINERVA_HIVE_PLUGIN_DIR=/path/to/plugin-hive-fork
```

### Heimdall routing fallback

If Heimdall routing is unavailable, set a fallback pair:

```bash
MINERVA_FALLBACK_CLI=claude
MINERVA_FALLBACK_MODEL=claude-haiku-4-5-20251001
```

Both must be set or neither — partial config fails loudly.

---

## Pre-baked plan defaults

By default (`MINERVA_PLAN_DEFAULTS_MODE=off`), every question parks and waits for an explicit
`submitAnswers` call. Pre-baked defaults let a run auto-answer predictable questions so it can
drive itself to completion unattended.

### Modes

| Mode | Behavior |
|------|---------|
| `off` | All questions park — classic behavior (default) |
| `agent` | Auto-answer `agent`-channel questions; still park `human`-channel questions |
| `auto` | Auto-answer every question a default resolves; only truly unresolvable questions park |

Quick switch via environment:
```bash
MINERVA_PLAN_DEFAULTS_MODE=agent   # recommended headless posture
MINERVA_PLAN_DEFAULTS_MODE=auto    # fully unattended
```

### Config file

For richer control, point `MINERVA_PLAN_DEFAULTS` at a YAML or JSON file:

```bash
MINERVA_PLAN_DEFAULTS=/path/to/plan-defaults.yaml
```

Example config (`docs/plan-defaults.example.yaml` in the repo):

```yaml
# off / agent / auto
mode: agent

# Answer sign-off / "ready to proceed?" gates affirmatively
skip_sign_off: true

# Answer tech-stack questions with this string
tech_stack: TypeScript / Node.js

# How to pick from a select option list: "recommended", "first", or "park" (never pick)
select_strategy: recommended

# Default for free-text questions. {idea} is interpolated with the run's idea brief.
free_text_default: >-
  Use your best judgment consistent with the idea brief and proceed with sensible,
  conventional defaults.

# Hard ceiling on auto-answers per drive sequence (loop guardrail)
max_auto_answers: 40

# Operator-pre-decided answers: matched by qid (exact) or question text (case-insensitive
# substring, or a list of substrings); first match wins, overrides all generic rules above.
answers:
  - match: ["metrics", "telemetry"]
    answer: "Yes, enable metrics."
  - match: "database"
    answer: "Postgres"

# Optional suffix appended to the initial kickoff drive prompt
drive_prompt_suffix: null
```

### Per-run override

Pass a `defaults` object directly to `startRun` to override for a single run:

```bash
echo '{"method":"startRun","params":{
  "idea":"scaffold a new TypeScript library",
  "defaults":{"mode":"auto","tech_stack":"TypeScript / Node.js"}
}}' | npx tsx bin/minerva.ts
```

Precedence, highest first: inline per-run `defaults` fields, then the per-run `defaults.file`,
then `MINERVA_PLAN_DEFAULTS_MODE`, then the `MINERVA_PLAN_DEFAULTS` file, then the built-in
defaults. `answers` accumulate across layers, with the higher layer's rules checked first.

### Operator defaults file

An operator defaults file records answers the operator has already given (git flow,
verification policy, CI, cross-god boundaries). A planning run that gets this file answers those
questions itself, and still parks on every question the file does not cover. The repo ships one at
`config/operator-defaults.yaml`.

Hand it to a run in any of three ways:

```bash
# Headless plan entry
npx tsx bin/minerva-plan.ts --idea "..." --defaults-file config/operator-defaults.yaml

# startRun ABI: a per-run file, plus optional inline overrides on top
echo '{"method":"startRun","params":{
  "idea":"scaffold a new TypeScript library",
  "defaults":{"file":"config/operator-defaults.yaml"}
}}' | npx tsx bin/minerva.ts

# Per deployment
MINERVA_PLAN_DEFAULTS=/abs/path/to/operator-defaults.yaml
```

A relative `file` path resolves against the Minerva process's working directory. A per-run file
that is missing or invalid fails the `startRun` call with `VALIDATION_FAILED`, because it was
asked for explicitly. The `MINERVA_PLAN_DEFAULTS` file is the exception: if it is broken, Minerva
logs a warning and ignores it. If `--defaults-file` is given without `--mode`, `minerva-plan`
uses the file's `mode` and doesn't force `auto`.

**Format.** It's the same plan-defaults schema as above, in YAML or JSON. Every field is optional. To get
"answer what's known, park the rest", the file switches off every generic fallback so that only
its `answers` rules can fire:

| Field | Value | Why |
|-------|-------|-----|
| `mode` | `auto` | Explicit answers apply to `human`-channel questions too (`agent` mode ignores them there) |
| `skip_sign_off` | `false` | Sign-off gates aren't rubber-stamped |
| `select_strategy` | `park` | No option is picked on the operator's behalf |
| `free_text_default` | `null` | No generic free-text answer |
| `tech_stack` | `null` | Decided per idea |

Each `answers` rule has:

- `qid` (string, optional): exact match on the question envelope's `qid`.
- `match` (string or non-empty list of strings, optional): case-insensitive substrings of the
  question text. Any one of them matching counts as a match.
- `answer` (string or list of strings, required): the text sent back through the same path as
  `submitAnswers`.

A rule needs `qid`, `match`, or both. The first matching rule wins. Keep `match` phrases
specific, because they're plain substrings: `"ci"` would also match "de**ci**sion", so the shipped
file uses phrases like `"ci pipeline"` and `"continuous integration"`.

```yaml
mode: auto
skip_sign_off: false
select_strategy: park
free_text_default: null
answers:
  - match: ["git flow", "base branch", "rebase", "pull request"]
    answer: >-
      Branch off `dev`; `main` is release-only. Merge `origin/dev` to update, never rebase.
      Open the PR against `dev`.
  - match: ["ci pipeline", "continuous integration", "wait for ci"]
    answer: CI is never a gate. Local tests plus the live check are the evidence.
```

Every auto-answer counts toward the run's `metrics.auto_resolutions`. Questions that no rule
answers park as `waiting_on_human` and show up in `getQuestions` like any other gate.

---

## `hive.config.yaml`

The repo root `hive.config.yaml` configures plugin-hive's own settings (used when Minerva drives
kickoff+plan):

```yaml
metrics:
  enabled: true          # Emit per-run planning metrics

git_flow:
  default_pr_base: dev   # Minerva cuts worktrees off dev, not main
  branch_strategy: per-epic

execution:
  default_methodology: tdd   # TDD discipline across all planning runs
```

---

## Security: `MINERVA_ALLOWED_TARGET_REPOS`

In environments where `startRun`'s `target_repo` could come from untrusted input (e.g. a
Multica ticket description), restrict which repos Minerva may target:

```bash
# Allow only specific repos (comma-separated slugs or absolute paths)
MINERVA_ALLOWED_TARGET_REPOS=example-org/billing-app,/home/ci/repos/api

# Unset (default) = no restriction
```

This prevents git-clone-injection attacks where a crafted `target_repo` value reaches `git`
with `ext::` or similar transport-helper injections. See `src/target-repo-signal.ts` for the
implementation.
