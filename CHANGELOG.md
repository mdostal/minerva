# Changelog

All notable changes to Minerva are documented in this file.

## [Unreleased]

### Fixed

- **A turn that asks nothing no longer parks the run** (PANT-2968): the question classifier
  returns a `turn_outcome`, and a `no_question` turn that did not finish the plan leaves the run
  `stalled` with the turn's text in `stall`, not `waiting_on_human` on a made-up question. Each
  question records `extraction` (`parsed`, or `passthrough` for raw output nothing could parse).
  `retractQuestion` / `minerva retract` withdraws a pending question that is not one, and
  `minerva report` lists suspect parks and stalled runs apart from real parks.

### Added

- **`minerva-plan` parks onto its own Pantheon ticket and resumes from it** (PANT-705): with the
  Pantheon adapter on (a core-api URL set and `GET /api/plugins/minerva` reporting the plugin
  enabled, or `MINERVA_PANTHEON_ADAPTER=on`), an exit-2 park posts the pending questions to
  `POST /api/feed/questions` on the `--ticket` with `run_ref {runner: "minerva-plan", run_id}`.
  Running `minerva-plan --ticket` again reads the ticket: not submitted exits 2 without running,
  submitted stages the answers and resumes the run once through `submitStaged` (in place for an
  unpushed park, from the park bundle on another instance; `--park-bundle` names it), and an
  already-resumed run is reported, not re-planned. The JSON report gains a `pantheon` object.
  Standalone parking is unchanged.

- **CLI and file contract for staging a whole answer set** (PANT-926): `minerva answer
  --answers-file <path>` stages a batch (`{"answers":[{question_id, answer}], "actor"}`) through
  `stageAnswers`, and `--actor` names who answered. `minerva questions --run <id> [--json]` lists
  the open set with `set_id`, `required` and each question's `draft`; `minerva pending` shows the
  same fields. `minerva submit` writes the new status to stderr, so a caller can tell `complete`
  from a run parked on a new question set. `minerva-plan`'s exit-2 report carries `set_id`,
  `required` and `draft` per pending question.

- **Terminal-run KPI events to core-api** (PANT-2086): when a run completes or is aborted,
  Minerva makes one `POST /api/gods/minerva/run-events` (pantheon-v2 PANT-2085, `schema_version:
  1`) carrying the run's status, duration, question and escalation counts, and its per-run KPIs;
  core-api forwards it to Argus. Fire-and-forget: one attempt with a 5 s timeout, the outcome is
  recorded on the run as `run_event`, and a failure is logged and never changes the run. A no-op
  without a core-api URL, or with `MINERVA_RUN_EVENTS=off`.

### Changed

- **`minerva report --html` redesigned** (Tools UI overhaul): the file now opens with a verdict
  ("2 runs waiting for your answer, 1 stuck") and what needs you, puts parked and stuck runs before
  instance metadata, shows each parked run as a card with its question and a click-to-select resume
  command, adds a runs-by-state bar, relative ages, a glossary, landmarks, section navigation, a
  stacked layout under 640px, and light and dark themes built from `.pHive/brand/design-tokens.json`
  (`src/brand-tokens.test.ts` keeps them in sync and checks WCAG AA). Still one self-contained,
  offline file with no scripts. Plain `<a href>` links to the docs are the only URLs in it.
- **Pages landing page** (`site/index.html`) rewritten: hero, an interactive park-and-resume preview,
  capabilities, how it works, a tabbed quickstart (agent, MCP, CLI) and a note on what the installer
  changes. It uses local fonts only, has no layout-shifting motion and respects reduced motion. The
  gh-pages root is hand-published, so copy `site/index.html` there when releasing.
- **MkDocs brand theme** (`mkdocs_docs/stylesheets/brand.css`) and a brand guide, design tokens and
  logo exploration under `.pHive/brand/`. The existing owl mark is kept.

### Removed

- **`SubagentDriver` and `MINERVA_DRIVER=subagent`** (PANT-2082): the driver waited for a
  `claude --bg` session on a timed loop over `claude agents --json`, and the claude CLI has no
  command that blocks until a background session finishes. It is retired with its tests and
  stub support; `MINERVA_DRIVER=subagent` now fails with `VALIDATION_FAILED` and names `spawn`
  (the default) and `forked` as the choices.

### Changed

- **One explicit submit resumes a run once with its whole answer set** (PANT-925): the run
  record's `draft` is the one store of staged answers. `stageAnswer` now records through the same
  write as `stageAnswers` (draft plus `answer_log`, same validation, still returns
  `{run_id, question_id}`), and `questions.yaml` shows each draft as the question's `answer`.
  `submitStaged` submits the open question set with one driver call: a hand edit in
  `questions.yaml` that differs from the draft wins and is logged with actor `file`; a required
  question with no answer is rejected with `VALIDATION_FAILED` naming it and nothing changes; a
  failed driver call returns every question to `pending` with its draft intact. `submitAnswers`
  accepts several answers when all of them belong to the open set: it stages them and resumes
  once if that completes the set (one answer behaves as before; `resumeRun` still takes one).
  Plan defaults for a multi-question set are staged as drafts (actor `defaults`) and submitted
  only when they complete the set; otherwise the run parks with the human questions pending.

- **No operator-laptop path defaults** (PANT-2083): greenfield runs no longer default to
  `~/repos/consus-seeds`. With `MINERVA_SEED_REPO` unset, a run with no resolved target repo
  starts from a fresh empty git repo (`git init`, one empty commit, branch `run/<run_id>`) in its
  own workspace; `MINERVA_SEED_REPO` still works as an opt-in seed, and a set-but-missing path
  still fails `startRun` with `VALIDATION_FAILED`. `defaultSeedRepoPath()` is removed. The
  non-Claude planner CLI is resolved from `HIVE_PLAN_AGNOSTIC_CLI`, then from the installed
  plugin under `~/.claude/plugins/`; the `~/code/plugin-hive-fork*` dev-checkout candidates are
  gone. When it can't be resolved, a `agnostic_plan_cli_unresolved` warning names the variable
  and the run plans with the built-in Claude driver. `MINERVA_REPO_CHECKOUT_BASE` (where an on-demand clone of a
  slug/URL target lands) now defaults to `$MINERVA_HOME/repos` instead of
  `~/Documents/work/dostal/code`.
- **MCP tool descriptions no longer tell callers to poll** (PANT-2082): `startRun` says it
  returns once the run has parked or finished, and that a pending `human` question goes to the
  host's park (under Pantheon: the answer raises a signal on the parked ticket and the caller
  is woken). `getRunStatus` and `getQuestions` are described as one-shot reads. `docs/abi.md`,
  the README, the MkDocs pages and the `minerva-plan` skill say the same, and the docs-contract
  test keeps `poll` wording out of them.
- **Minerva's narrow job: planning only; git network side effects are one switch** (PANT-2084):
  `MINERVA_GIT_SIDE_EFFECTS=on|off` decides whether Minerva clones, fetches, commits and pushes.
  Unset, it is `off` when a Pantheon core-api URL is configured and `on` otherwise, so standalone
  use is unchanged. With it off, `target_repo` must be a local path to an existing checkout (a
  slug or URL is refused), the run plans in a worktree cut from that checkout without fetching,
  leaves the plan uncommitted, and reports `plan_artifacts` (`workspace_path`, `branch`, `paths`)
  on the run record, `getOutput` and `minerva-plan --json` for the runtime to commit and push.
  `parkRun` no longer pushes by default in that mode, and resuming a pushed bundle is refused.
- **`minerva-plan --commit` / `--push` are ignored** (PANT-2084): the CLI's own commit and push
  were a second copy of the completion push and are deleted; the flags print a deprecation note.
  The dead `commitPlan` / `pushPlan` helpers are gone too.
- **Harness setup is install-time only** (PANT-2084): `src/agent-setup.ts` is loaded only by
  `minerva agent init|status`, through a dynamic import; a test guards that no run path reaches it.
- **Minerva sends its own caller token, never the operator token** (Pantheon first-cut-trust 1c):
  the token on core-api writes is now selected by `MINERVA_OPERATOR_TOKEN_TAGS`, default
  `provider=pantheon,kind=caller-token,caller=runtime-agent` (the runtimes' agent token), injected
  into `$PANTHEON_SECRETS_SHARED_DIR` and sent as `x-pantheon-operator-token`. The hard-coded
  `provider=pantheon,kind=operator-token` selector is gone, with no fallback: a selector carrying
  `kind=operator-token` is refused with a warning and nothing is injected. The inject file is now
  `minerva-caller-token-<uuid>.env` (key `PANTHEON_CALLER_TOKEN`), and the degrade warning reads
  `minerva: caller token unavailable (...)`.

### Added

- **Resume without an answer, and a fallback when the session is gone** (PANT-1249): runs record
  an epoch-numbered park, and `getRunStatus` returns it as a `pantheon:park-record/v1`. The new
  `resumeOnCause` method resumes a time- or signal-parked run with no answer and drives one turn;
  its required `park_epoch` is the idempotency key.
  Resumes are claim → turn → settle, so a duplicate returns `already_resumed` without a turn and
  a crash mid-resume leaves the question answerable. When the drive session no longer resolves,
  the turn is rebuilt from the run's worktree (`resumed_via: "state"`). `submitAnswers` now
  returns `{result: {}, outcome, run_id, park_epoch, resumed_via?}` and refuses a multi-answer
  set whole (stage a set with `stageAnswers` and send it with `submitStaged`).
  Per PANT-1257 (a), a worktree run commits and pushes its branch `run/<id>` every time it parks,
  and the park record's `state_ref` is `{kind: "git", repo, branch, sha}` with the sha on the
  remote. Paths that don't push (a `fresh_init` workspace, the review lane, `MINERVA_PARK_PUSH=0`,
  or a push that failed) record `{kind: "file", path, device_local: true, reason}`.
- **`minerva report`** (PANT-1261, #103): one read-only, offline command showing an instance's
  state: identity, runs by state, each parked run with its open questions and resume command,
  stale `in_progress` runs flagged as `stuck` (with the reason), workspace disk use against the cleanup
  ledger, and what still needs attention. `--output json` emits the same facts for callers;
  `--html` prints a single self-contained file.
- **Claude credential for spawned children** (PANT-1169, #99): when neither
  `CLAUDE_CODE_OAUTH_TOKEN` nor `~/.zshrc` provides one, Minerva resolves the Claude credential
  through Pantheon's `POST /api/secrets/inject` (`MINERVA_CLAUDE_TOKEN_TAGS`, default the runtime's
  `MULTICA_RUNTIME_CLAUDE_TOKEN_TAGS`, else `provider=anthropic,project=ffevents`), deletes the file,
  and hands the value to each spawned `claude` child (spawn, subagent, forked and agnostic drivers).
  Inside the Multica runtime every planning run used to die on `Not logged in` before its first
  turn. Standalone use is unchanged; `MINERVA_CLAUDE_CREDENTIAL_INJECT=off` skips it.
- **Operator token on core-api writes** (PANT-1093): `POST /api/route/select` (driver and agnostic
  planner) and plan-runner's `/api/backlog/issues` writes now send `x-pantheon-operator-token`, so
  `PANTHEON_REQUIRE_OPERATOR_TOKEN=enforce` no longer 401s every headless plan run at route
  selection. The token is fetched through core-api's `/api/secrets/inject` onto the shared secrets
  volume, read, deleted and cached for 60s (`src/operator-token.ts`); a failed refresh keeps the
  last working token, and an unresolvable one degrades to an unauthenticated request with the
  reason logged once.
- **ABI smoke harness and `docs/abi.md`** (PANT-995): `tests/e2e/abi-smoke.test.ts` drives the
  whole public ABI end to end (`startRun` → `getQuestions` → `submitAnswers` → `getOutput`, plus
  `getRunStatus`, `listRuns`, `abortRun`, `getMetrics` and the error envelopes) through real
  `bin/minerva.ts` subprocesses, with a scripted stub planner (`tests/e2e/abi-smoke-planner.mjs`)
  serving the driver turns. `docs/abi.md` is a one-table ABI summary, and the docs-contract test
  now checks that its method table lists exactly the registered methods.
- **Operator defaults file for headless planning** (PANT-996): `config/operator-defaults.yaml`
  records the operator's standing answers (git flow, verification policy, CI is never a gate,
  cross-god boundaries). A planning run takes it with `startRun` `params.defaults.file` or
  `minerva-plan --defaults-file`, answers those questions without parking, and still parks on any
  question the file doesn't cover. Plan-defaults also gained `select_strategy: park` (never pick
  a select option for the operator) and list-valued `answers[].match`. The format is documented in
  `mkdocs_docs/configuration.md`.
- **MkDocs documentation site** (PANT-188): a full MkDocs Material reference site under
  `mkdocs_docs/`, a custom landing page at `site/index.html`, and a two-zone GitHub Pages deploy
  workflow that only ever writes the `/docs/` subdirectory of `gh-pages`.
- **Docs-contract test** (PANT-907): `src/docs-contract.test.ts` fails if a method registered in
  `dispatch.ts` is missing from `mkdocs_docs/abi-reference.md` (or the reverse), and if the
  documented `submitAnswers` example no longer passes the handler's answer validation.
- **`stub-claude` test harness**: `bin/stub-claude.ts` is a fake `claude` CLI (`-p`, `--bg`,
  `agents --json`, `stop`). The test suite uses it by default (see PANT-905 below), replacing 35
  skip guards so the full suite runs auth-free.
- **`getMetrics` ABI method** (PANT-906): cross-run planning KPIs from local run records only
  (no network), overall, by driver and by route lane: run count by status, completion rate, and
  median/p90 turns, escalations, auto-resolutions and time-to-spec. Also exposed as an MCP tool
  and as `minerva metrics`. Runs now record their route lane (`metrics.lane`: core-api's `chosen_lane` when the route came with a decision, else `"<cli>:<model>"`).
- **Driver lifecycle telemetry for every driver**: `SpawnDriver` and `SubagentDriver` now emit
  the same `driver_started`/`driver_succeeded`/`driver_failed` events as `ForkedHiveDriver`.
  Events carry a `driver` field; `driver_succeeded` carries `lane`.

### Changed

- **A parked run records its whole open question set** (PANT-923): `ForkedHiveDriver` surfaces
  every unanswered question of the pending envelope at once, and the run parks all of them with a
  shared `set_id` and the envelope's `required` flags. Answers are written onto the answered
  question's own `qid`. Optional questions left when the envelope closes become `superseded`.
  Prose drivers still park one question per turn (`set_id` = its own id). Both fields are
  optional, so older run records still load.
- **Hermetic test suite; typecheck enforced in CI** (PANT-905): `npm test` always uses the stub
  `claude` and never probes or calls the real CLI; set `MINERVA_TEST_REAL_CLAUDE=1` for live
  integration. If the stub can't be installed the suite fails loudly instead of falling through
  to a real `claude` on PATH. `npm run test:hermetic` runs the suite behind a tripwire `claude`
  that fails if invoked. The plugin-hive-fork tests drop their hardcoded developer path and skip
  with a reason unless `MINERVA_HIVE_PLUGIN_DIR` and `MINERVA_TEST_REAL_CLAUDE=1` are set. A new
  `build` script (alias for `typecheck`) makes the shared CI workflow's `npm run build
  --if-present` step enforce `tsc --noEmit`.
- **Route selection accepts core-api's live `chosen_lane` shape** (PANT-901): `/api/route/select`
  returns `{decision_id, chosen_lane, ...}` with no `cli`/`model`. The CLI now comes from the lane
  id's runtime prefix (`claude@ffevents` → `claude`, `gemini` → `opencode`) and the model from the
  response or `MINERVA_DRIVE_MODEL`. An unmapped lane still goes to the
  `MINERVA_FALLBACK_CLI`/`MINERVA_FALLBACK_MODEL` fallback or fails with `HeimdallRouteError`. The
  latest `decision_id`, `chosen_lane` and `experiment_arm` are recorded in `getRunStatus` metrics.
- **Sibling-god calls go through Pantheon core-api** (PANT-255): `plan-runner.ts` no longer shells
  out to the Multica CLI; it uses core-api's `/api/backlog/issues` endpoints via
  `PANTHEON_CORE_API_URL`. `driver.ts` and `agnostic-plan-driver.ts` no longer call Heimdall over
  HTTP; route selection is `POST /api/route/select` via `MINERVA_PANTHEON_ROUTE_SELECT_URL` or
  `MINERVA_PANTHEON_CORE_API_URL`. The old `MINERVA_HEIMDALL_URL` and
  `MINERVA_HEIMDALL_AVAILABLE_ROUTE_URL` variables are no longer read.

### Fixed

- **on/off/yes/no envelope answers reach plugin-hive as strings** (PANT-2119): the forked
  driver now writes answered envelopes with the YAML 1.1 schema, so words such as `on`, `off`,
  `yes` and `no` are quoted. plugin-hive's gateway reads envelopes with PyYAML `safe_load` (YAML
  1.1), which turned the unquoted words into `True`/`False`; kickoff's `collaborative_reviews`
  answered `on` was recorded as `false`.

- **Filed stories name their dependencies by ticket identifier** (minerva#97, PANT-1160): every
  story with a dependency now gets a `Depends on: FFE-111 (vt2-01-...)` line, the form Auriga's
  dependency gate (auriga#260) reads, instead of a slug or prose it cannot resolve. Stories are
  filed dependencies-first so each sibling's identifier is known when the line is written, and a
  sibling id named only in prose ("Depends on wall-1") counts as a dependency too. The line comes
  with a note telling the agent not to self-block, and to set `blocked_reason` to
  `dependency:<ids>` if it must, so the ticket can be re-queued. A dependency with no identifier
  yet goes on a comment line, never as a slug on the `Depends on:` line.

- **Parked stories no longer run before their gate opens** (PANT-929): Multica runs any
  agent-assigned issue regardless of status, so stories filed in `backlog` with an assignee ran
  straight through the decision gate. `fileStoriesToMultica` never sends an assignee (now covered
  by tests). A new `park` option (`--park` on `minerva-plan` and `minerva --resume`) files the
  stories in `backlog`, and `promoteParkedStories` / `minerva-plan --promote <ids>` moves them to
  `todo` once the gate opens, still unassigned. The minerva-dev agent instructions now say the same
  for stories created by hand.

- **Core-api URL under the Pantheon runtime** (PANT-900): Minerva now also reads
  `PANTHEON_API_URL`, the variable the Pantheon runtime actually exports, so `minerva-plan` runs
  under Pantheon find core-api. One resolver (`src/pantheon-core-api.ts`) serves route select and
  backlog calls, with precedence `MINERVA_PANTHEON_CORE_API_URL` > `PANTHEON_CORE_API_URL` >
  `PANTHEON_API_URL`. The `--ticket` help text no longer claims the ticket comes from the multica CLI.
- **Target repos clone over https by default** (PANT-902): a bare `owner/repo` `target_repo` slug
  is now cloned from `https://github.com/<slug>.git` instead of `git@github.com:<slug>.git`, which
  failed with "Host key verification failed" in runner containers. Set
  `MINERVA_GIT_CLONE_PROTOCOL=ssh` to keep ssh. Explicit URLs are used as given, and a clone failure
  now names the URL and the variable.
- **Run-record races** (PANT-904): `run.yaml` is written atomically (temp file in the same
  directory, fsync, rename), every read-modify-write holds a per-run lockfile (`run.lock`,
  broken after `MINERVA_RUN_LOCK_STALE_MS`, default 10s), and `complete`/`aborted` are sticky. An
  `abortRun` that lands while a turn is in flight now stays `aborted`, and concurrent ABI calls
  no longer lose each other's fields or metrics counts.
- **Stale worktree base**: `startRun` now fetches and fast-forwards `origin/dev` in the target repo
  before cutting the run's worktree (non-fatal if offline or diverged).
- **Docs drift** (PANT-907): the ABI reference, quickstart, architecture page, README and VISION
  now match the code. Covers the `submitAnswers` `question_id` field, the `capabilities` result,
  the removed `startRun.constraints`, seed-repo workspace allocation, `getRunStatus.metrics`,
  `getOutput.epics`, the `ForkedHiveDriver` status, the version and in-process auto-answering.
- **Escalations no longer inflate on polling** (PANT-906): `metrics.escalations` counted every
  `getQuestions(channel: "human")` call that returned questions, so polling a parked run counted
  the same escalation many times. Each human-channel question now counts once, when it is parked
  on the human queue (stamped `escalated_at`); `getQuestions` is read-only.

## [0.3.0] - 2026-08-20

### Added

- **Driver lifecycle telemetry for `ForkedHiveDriver`** (triage `t-009`, recovered from a stale, never-merged PR): a new `src/telemetry.ts` (`emitTelemetryEvent`) emits `driver_started`/`driver_succeeded`/`driver_failed` JSONL events to `<MINERVA_HOME>/events/`, a flat cross-run operational log an operator can tail/ship externally — deliberately separate from the existing per-run `RunMetrics` system. Scoped to `ForkedHiveDriver` only. Telemetry never swallows or alters the original error path.

### Fixed

- **`target_repo` allowlist no longer shells out to git unnecessarily** (triage `t-011`, found by a round-2 `/grill` pass on the just-shipped hardening epic): `isTargetRepoAllowed()` skips slug derivation entirely for `MINERVA_ALLOWED_TARGET_REPOS` entries that are clearly local paths — the pre-existing exact-string match already covers them, so this was dead work that also made the allowlist outcome depend on unrelated filesystem state. Behavior-preserving, not a semantic change.

### Changed

- **`driver-telemetry-and-allowlist-fix` release finalization.** `/execute` applied the planned `minor` version bump (`0.2.1` → `0.3.0`).

## [0.2.1] - 2026-08-19

### Security

- **Two informational hardening notes from the pre-public-release security review, closed** (triage `t-008`, epic `harden-run-id-and-target-repo-boundaries`): `run_id` is now validated as UUID-shaped at both ABI boundaries (`dispatch.ts`'s stdin-JSON routing, `mcp-server.ts`'s MCP tool handler) before it can reach a filesystem path join — scoped deliberately to the boundary, not `run-manager.ts` itself, so internal call sites that use non-UUID placeholder values keep working unchanged. An optional `MINERVA_ALLOWED_TARGET_REPOS` env var lets operators of less-trusted deployments constrain which local repo paths `startRun` may target (comma-separated slugs and/or absolute paths); unset (the default), behavior is completely unchanged. Both additive, opt-in-by-default, TDD'd, and independently cross-verified by two separate implementation passes plus a fresh-eyes review before merging.

### Changed

- **`harden-run-id-and-target-repo-boundaries` release finalization.** `/execute` applied the planned `patch` version bump (`0.2.0` → `0.2.1`).

## [0.2.0] - 2026-08-19

### Added

- **Pre-baked plan defaults — fresh headless runs no longer hang** (`feat/prebaked-plan-defaults`): a new `plan-defaults` layer lets a fresh plan run supply operator-pre-decided answers to the standard kickoff/plan gate questions automatically, so an idea-build drives kickoff+plan to a finished epic+stories unattended instead of parking on the first gate. Three modes (`off` = classic park-everything default; `agent` = auto-answer routine/`agent`-channel gates, still escalate genuine strategic `human` gates per AD-5; `auto` = fully unattended). Config resolves from built-in → `MINERVA_PLAN_DEFAULTS` file → `MINERVA_PLAN_DEFAULTS_MODE` env → per-run `startRun params.defaults`, with sign-off/tech-stack/select-strategy/free-text/explicit-answer rules — all overridable per-run. Envelope questions now carry `kind`/`options`/`qid` end-to-end so selects get a real option picked, not just a free-text answer. See `docs/plan-defaults.example.yaml`.
- **Auriga-invokable headless-plan entry** (`bin/minerva-plan`): a router-facing one-shot command that turns a Multica ticket (or an idea-brief/idea) into a dependency-tracked epic + stories headlessly (pre-baked defaults, `mode: auto`), writes the `.pHive` epic+stories, and — with `--file-to-multica` — files the decomposed stories back to Multica as sub-issues linked to the origin ticket (left unassigned per standing policy). This is the interface Auriga routes an un-planned ticket to; only the resulting PLANNED stories then go to dev agents. Backed by `src/plan-runner.ts`; the core ABI stays Multica-agnostic. A `minerva-dev` Multica agent persona runs this on assigned tickets.
- **One-command agent/harness onboarding** (`feat/agent-interactivity`): Minerva has no UI of its own, so every agent/harness driving it now gets a discoverable, top-of-README install path, modeled directly on the sibling Pantheon project Portunus's real, shipped `agent init`/`status` pattern. `minerva mcp` (`src/mcp-server.ts`) exposes the existing 8-method ABI as real MCP tools via `@modelcontextprotocol/sdk` — a thin adapter over `dispatch()`, no new business logic, same result/error contract as the stdin-JSON ABI, tool descriptions carrying the AD-5 no-autonomous-progress contract and agent/human channel semantics for the calling agent. `minerva agent init`/`minerva agent status` (`src/agent-setup.ts`, `--harness claude|codex` narrows either) detect installed harnesses, register the MCP server (targeted `claude mcp get <name>`, never the slow `claude mcp list`), and install the `minerva-plan` usage skill to `~/.claude/skills/` — idempotent, safe to re-run. `scripts/install.sh` chains an install with `agent init` into one `curl -fsSL https://mdostal.github.io/minerva/install.sh | bash` line, now the README's top section. Fixed a real npm name collision along the way (npm's existing `minerva` is an unrelated, unmaintained package) — the distribution name is now `pantheon-minerva`; the installed command stays plain `minerva`. Finalized with a real icon (three independent, blind AI design candidates compared side by side, operator's pick verified for real at true favicon sizes, not just trusted on self-report) and a live public GitHub Pages landing site at `https://mdostal.github.io/minerva/`.

### Security

- **Git-clone-injection in `resolveLocalCheckout` closed ahead of this project's first public release** (`src/target-repo-signal.ts`, found via a full-repo `/plugin-hive:review --security`): a `target_repo` value can originate from a Multica ticket's free-text description/title (`bin/minerva-plan.ts`'s `--ticket` flow, via `parseTargetRepoLine`), not just an operator-typed CLI flag, so it must be treated as untrusted. The existing `isUrl` classification was a loose heuristic (`git@`/`://`/`github.com` substring match), not a safe allowlist — a crafted value such as `ext::sh%-c%<cmd>%git@` matched it and reached `git clone` verbatim, letting git's `ext::` remote-helper transport execute an arbitrary command (a known git-clone-injection class). Fixed by scoping the clone subprocess to `GIT_ALLOW_PROTOCOL=file:https:ssh` — git's own transport allowlist — rather than hand-rolling a URL-shape regex. Verified with a real regression test that proves the payload is refused, not merely "made to look fixed": this development machine's git already blocks the `ext::` transport by its own current-version default, but the same class of payload via the `fd::` transport was **not** blocked by default, confirming the underlying code-level gap was real and that this fix is genuine defense-in-depth rather than a no-op.

### Fixed

- **`startRun` no longer fails end-to-end in a stock environment** (`feat/fix-startrun-heimdall-routing`): `resolveRuntimeRoute()` now fails fast with a typed `HeimdallRouteError` (mapped to a new `UPSTREAM_ERROR` ABI error code, distinct from `UNKNOWN_METHOD`) instead of an untyped, mislabeled exception — root-scoped so `SpawnDriver`, `SubagentDriver`, `ForkedHiveDriver`, and `submitAnswers` all inherit the fix. An optional operator-declared `MINERVA_FALLBACK_CLI`/`MINERVA_FALLBACK_MODEL` pair can substitute for a failed Heimdall lookup (fail loud on partial config, never inferred). The hardcoded, invalid `task-type=kickoff` Heimdall query param is corrected to `task-type=planning` (evidenced against Heimdall's own closed enum and an already-working sibling call). A run whose first drive turn fails before ever reaching a question is now automatically transitioned to `aborted` via the existing `abortRun`/`recordCleanup` mechanism (AD-4-compliant, record-and-signal only) instead of being left permanently orphaned.
- **Two stale `plan_runtime='gemini'` test expectations in `kickoff-engine.test.ts`, root-caused and rewritten** (`feat/fix-kickoff-engine-plan-runtime-tests`, triage t-004): not a bug in the freezing code path. `src/agnostic-plan-driver.ts`'s `resolveAgnosticPlanDriver()` short-circuits to `null` whenever `MINERVA_TEST_DRIVE_PROMPT` is set (a deliberate "bulletproof claude fallback" test seam from the runner-agnostic PLAN driver work) — and `kickoff-engine.test.ts`'s fixture sets that variable unconditionally, so the two tests could never reach the Heimdall-route resolution they were asserting against. Rewrote both to assert the guard's actual (correct) current behavior instead of deleting them. Surfaced a real, separately-scoped coverage gap — `resolveAgnosticPlanDriver`'s positive path (actually picking a non-claude runtime) has zero test coverage anywhere — filed as its own triage item (t-007), not pulled into this fix.
- **7 remaining test-suite failures on this dev machine, fully root-caused and fixed** (`feat/fix-test-suite-flakiness-t006`, triage t-006): the original "needs live Heimdall/claude" hypothesis was wrong. `src/prebaked-plan-defaults.test.ts` never self-provisioned `MINERVA_SEED_REPO` the way its sibling `full-loop.test.ts` does (a gap `minerva-value-audit`'s seed-repo-hermeticity story's scope missed) — fixed by matching that sibling's exact pattern. `src/deadline-renewal-ownership.test.ts` and `src/real-forked-hive-driver.test.ts` hardcoded a `plugin-hive-fork` checkout path under a different developer's username — made configurable via the same `MINERVA_HIVE_PLUGIN_DIR` the code under test already reads (old value kept as fallback default), and now skip gracefully with a clear, actionable message instead of hard-failing when no real checkout is present, preserving these tests' deliberate AD-1 no-mocking intent. The other ~10 originally-reported failures did not reproduce on a fresh full run post-merge and are confirmed transient, not a new finding.

### Removed

- **All direct Consus (renamed Delphi) coupling ripped out of Minerva's core** (`feat/rip-out-consus-coupling`): restores compliance with Minerva's own pre-existing, already-approved v1 requirement (zero dependency on Delphi/Auriga/Vulcan/Multica/votem existing). Deleted the 4 dedicated `consus-*.ts` modules and their ABI methods (`resumeFromConsusAnswer`, `resumeAnsweredConsusDecision`, `pollConsusAnswers`, `pollAndResumeConsusAnswers`). `kickoff-engine.ts`'s core turn-recording path no longer unconditionally posts every question to Consus — a real Consus service happening to be reachable used to silently flip run status to `awaiting-consus` (now removed from `RunStatus` entirely) instead of `waiting_on_human`, breaking 20 tests on at least one developer machine. `bin/minerva.ts`'s `--poll-consus`/`--poll-and-resume`/`--consus-item-file` flags are gone; its `--resume` capability (answer a parked run's question, optionally file to Multica) is rebuilt on the core provider-neutral ABI with no Consus dependency. `bin/minerva-plan.ts` was evaluated against the standalone bar and passes (its core function needs no sibling god) — stays as-is. Multica coupling (already flag-gated, not implicated in the test breakage) is unchanged, out of scope for this release.
- **Live pause/resume PoC, run against the ripped-out core plus the Heimdall routing fix**: a real ambiguous idea driven end-to-end through `bin/minerva.ts` from two separate external caller processes — 7 turns, 3 real human/agent-classified escalations, status stayed `waiting_on_human` throughout (never `awaiting-consus`) with a real Consus instance reachable the entire time, zero Consus references anywhere in the run's on-disk state, and the new `MINERVA_FALLBACK_CLI`/`MINERVA_FALLBACK_MODEL` fallback exercised live with no Heimdall running. Confirms the standalone claim and the pause/resume value proposition are real, not just type-level.
- **`bin/ideate-to-consus.mjs` removed entirely** (`feat/remove-ideate-to-consus`): the previous release kept this tool as a boundary-noted, explicitly-excluded sibling script since its whole purpose is a Consus/Janus round-trip. Per operator direction, the idea↔decision-surface round trip is Pantheon-layer integration glue, not something that belongs inside Minerva's repo at all — even opt-in. Deleted the tool (634 lines) and its demo artifacts under `docs/ideation/pan-6965/` and `docs/ideation/pan-6963/`. Cleaned two dead `MINERVA_CONSUS_DECISIONS_URL` env-var references left over in `tests/e2e/ForkedDriverFlow.test.ts` (confirmed nothing in `src/`/`bin/` reads that variable anymore). `src/run-manager.ts`'s `consus-seeds` default seed-repo naming and VISION.md/README.md's Pantheon-architecture mentions of "Delphi / Consus" are unchanged — neither is part of this loop (the former is a template-repo naming convention with no API coupling; the latter correctly describes Consus as an external consumer of Minerva's generic `waiting_on_human` channel, which is exactly the intended shape).

### Changed

- **`minerva-value-audit` release finalization.** `/execute` applied the planned `patch` version bump (`0.1.1` → `0.1.2`).
- **`fix-startrun-heimdall-routing` release finalization.** `/execute` applied the planned `patch` version bump (`0.1.1` → `0.1.2`, parallel line -- reconciled to `0.1.5` on merge to `dev`, see below).
- **`rip-out-consus-coupling` release finalization.** `/execute` applied the planned `patch` version bump (`0.1.2` → `0.1.3`).
- **`remove-ideate-to-consus` release finalization.** Applied the planned `patch` version bump (`0.1.3` → `0.1.4`).
- **`fix-kickoff-engine-plan-runtime-tests` release finalization.** Applied the planned `patch` version bump (`0.1.4` → `0.1.5`).
- **Merge reconciliation.** `minerva-value-audit` and the `fix-startrun-heimdall-routing` chain were sibling branches cut from the same `dev` point and bumped the patch version independently. Reconciled to `0.1.5` (the chain's tip) on merge -- both lines' changes are included; no functional version conflict, just two parallel patch counters converging.
- **`fix-test-suite-flakiness-t006` release finalization.** Applied the planned `patch` version bump (`0.1.5` → `0.1.6`).
- **Operator decision (2026-08-16): `ForkedHiveDriver`'s production dependency stays open, and that's accepted, not blocking.** Minerva ships now with the explicit expectation that operators set `MINERVA_HIVE_PLUGIN_DIR` at a `plugin-hive-fork` checkout to use `MINERVA_DRIVER=forked` — no code change, just a documented interim posture (see `docs/decisions/002-pr341-production-dependency.md`). Filed `firefly-events/hive-workshop#127`, porting `firefly-events/plugin-hive#341`'s headless-question-protocol implementation into the real dev repo behind plugin-hive's release mirror (`hive-workshop` carries the CI/CodeRabbit automation the release-mirror PR never had), reconciled against 164 commits of drift, all 50 tests re-verified in that repo's own environment before opening.
- **`agent-interactivity` release finalization.** `/execute` applied the planned `minor` version bump (`0.1.6` → `0.2.0`).

## [0.1.1] - 2026-07-26

**Minerva ships as an agent-drivable idea-to-spec engine — plugin-hive's kickoff+plan flow is now callable end-to-end over a stable subprocess ABI, with a swappable, orphan-resistant driver underneath.**

### Added

- **Subprocess ABI + Run Manager** (PR #1): Minerva now exposes a JSON-over-stdio ABI (`capabilities`, `startRun`, `getQuestions`, `submitAnswers`, `getOutput`, `abortRun`, `getRunStatus`, `listRuns`) that drives plugin-hive's kickoff+plan skills headlessly against an isolated, per-run git workspace — a fresh worktree branch cut from `dev` for an existing repo, or a scratch git-init for a greenfield idea.
- **Question extraction + escalation classification** (PR #1): each headless turn's question is extracted via a constrained `--json-schema` call and self-classified (`agent` vs `human`) against an escalate/absorb principle, so callers only ever see clean, routed questions rather than raw prose.
- **Output emission + cleanup ledger** (PR #1): a completed run's approved epic+stories are served through `getOutput` (never a partial artifact), and every run's completion or abort is durably recorded in an append-only cleanup ledger for external garbage collection — Minerva itself never deletes a workspace.
- **Swappable Driver abstraction** (PR #2): the mechanism that actually drives a headless turn is now a `Driver` interface with two implementations behind `MINERVA_DRIVER` — the existing `claude -p`/`--resume` spawn mechanism (now with real SIGINT/SIGTERM hardening), and an opt-in `claude --bg`-based driver that survives its own launching process being killed, closing the orphaned-subprocess failure mode that motivated this release. A configurable `MINERVA_TURN_TIMEOUT_MS` ceiling and automatic session cleanup on timeout round out the hardening.

### Fixed

- Orphaned `claude` subprocesses that survived Minerva's own process exiting on interrupt, with no way to resume or reap them, are eliminated for the opt-in `MINERVA_DRIVER=subagent` path, and gracefully interrupted (SIGINT/SIGTERM) for the default path (PR #2).
