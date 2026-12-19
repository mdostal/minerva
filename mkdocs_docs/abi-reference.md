# ABI Reference

Minerva exposes a **JSON-over-stdio subprocess ABI**: one `{method, params}` request on stdin,
one `{result}` or `{error}` response on stdout, exit `0` on success, exit `1` on error. Every
call is a fresh process; run state persists on the filesystem.

The wire format is compatible with plugin-hive's task-tracking adapter ABI (v1.0.0).

## Envelope format

**Request:**
```json
{"method": "methodName", "params": {"key": "value"}}
```

**Success response:**
```json
{"result": {"key": "value"}}
```

**Error response:**
```json
{"error": {"code": "ERROR_CODE", "message": "Human-readable message", "retry_after_ms": null}}
```

---

## `capabilities`

Declare the ABI version. Call this once from any long-lived caller to check which ABI it is
talking to. It does **not** list methods; the method set is the one documented on this page.

**Params:** none

**Returns:**

| Field | Type | Description |
|-------|------|-------------|
| `abi_version` | string | Semver — the Minerva ABI version (currently `1.0.0`) |

**Example:**
```bash
echo '{"method":"capabilities"}' | npx tsx bin/minerva.ts
```
```json
{"result":{"abi_version":"1.0.0"}}
```

---

## `startRun`

Allocate a new run: reserve a run id, create an isolated workspace, and begin the kickoff+plan
loop.

**Params:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `idea` | string | yes | The idea or feature brief to plan |
| `target_repo` | string | no | Absolute path to an existing local repo. Minerva cuts a git worktree off that repo's `dev` branch. If absent, see *Workspace allocation* below. |
| `defaults` | object | no | Per-run plan-defaults override. `defaults.file` names a YAML/JSON defaults file (e.g. `config/operator-defaults.yaml`) loaded under the inline fields (see [Configuration](configuration.md#operator-defaults-file)) |

Any other params are ignored.

**Returns:**

| Field | Type | Description |
|-------|------|-------------|
| `run_id` | string | UUID — use this in all subsequent calls |

**Example:**
```bash
echo '{"method":"startRun","params":{"idea":"add SSO to the billing app"}}' \
  | npx tsx bin/minerva.ts
```
```json
{"result":{"run_id":"f47ac10b-58cc-4372-a567-0e02b2c3d479"}}
```

`startRun` returns only after the first drive turn and any in-process auto-answering (see
[`submitAnswers`](#submitanswers)) have finished.

!!! note "Workspace allocation"
    The workspace lives at `MINERVA_HOME/runs/<run_id>/workspace`, on branch `run/<run_id>`
    cut from `dev`. It is a git worktree of the first repo this order resolves:

    1. `target_repo`, if given
    2. a god/component repo from `MINERVA_REPO_MAP` whose key matches the idea
    3. `MINERVA_INCUBATOR_REPO`, if set
    4. `MINERVA_SEED_REPO`, if set. If that path doesn't exist, `startRun` fails with
       `VALIDATION_FAILED`.

    When none of them resolves, the workspace is a fresh empty git repo (`git init`, one empty
    commit, no remote), and the finished plan is not pushed anywhere.

    If `MINERVA_ALLOWED_TARGET_REPOS` is set, a repo resolved by steps 1–3 must be on that
    allowlist or `startRun` fails with `VALIDATION_FAILED`.

---

## `getRunStatus`

Check the current status of a run.

**Params:**

| Field | Type | Description |
|-------|------|-------------|
| `run_id` | string (UUID) | The run to query |

**Returns:**

| Field | Type | Description |
|-------|------|-------------|
| `status` | string | One of: `in_progress`, `waiting_on_human`, `stalled`, `complete`, `aborted` |
| `stall` | object? | Only when `status` is `stalled`: `{kind: "no-question" \| "retracted", at, text, reason, confidence?, question_id?}` |
| `metrics` | RunMetrics \| null | Per-run planning metrics (`null` for runs recorded before metrics existed) |
| `park` | ParkRecord \| null | The open park, shaped as `pantheon:park-record/v1`; `null` when the run is not parked or is finished |

**`ParkRecord` shape** (pantheon-v2 `contracts/l1/interaction-lifecycle.ts`):

| Field | Type | Description |
|-------|------|-------------|
| `schema` | `"pantheon:park-record/v1"` | |
| `integration` | `"minerva"` | |
| `run_id` | string | |
| `park_epoch` | number | Increments on every park. A resume names the epoch it is resuming. |
| `reason` | object | `{kind:"awaiting-answer", question_id, open_qids}`, `{kind:"awaiting-time", not_before, renewals}` or `{kind:"awaiting-signal", signal_key, not_after?}` |
| `parked_at` | string | ISO 8601 |
| `open_qids` | string[] | Pending question ids |
| `state_ref` | object | Where the parked state lives (PANT-1257). `{kind:"git", repo, branch, sha}` when the run's branch `run/<id>` was pushed at park time: the sha resolves on the remote from a fresh clone. Otherwise `{kind:"file", path, device_local: true, reason}`: the run's worktree on the parking host only (fresh_init workspace, review lane, `MINERVA_PARK_PUSH=0`, or a failed push). |
| `resume` | object | `{method:"session", session_id}` when the drive session can be resumed, `{method:"state"}` when the next turn must rebuild from `state_ref` |
| `workspace` | object | `{host, path}` |

**`RunMetrics` shape:**

| Field | Type | Description |
|-------|------|-------------|
| `turns` | number | Driver turns taken so far |
| `escalations` | number | `human`-channel questions parked for a human, each counted once when parked (reading via `getQuestions` never counts) |
| `auto_resolutions` | number | Questions answered in-process from plan defaults |
| `driver` | string | Driver that ran the turns (e.g. `spawn`, `forked`, or an agnostic-plan runtime) |
| `lane` | string? | Route lane of the run's first driver turn that reported one: core-api's `chosen_lane` (e.g. `claude@ffevents`) when the route came with a decision, otherwise `"<cli>:<model>"` |
| `started_at` | string | ISO 8601 timestamp |
| `elapsed_ms` | number? | Set once the run finishes or is aborted |
| `finalized_at` | string? | ISO 8601 timestamp, set with `elapsed_ms` |
| `decision_id` | string? | core-api `/api/route/select` decision behind the latest routed turn |
| `chosen_lane` | string \| null? | Lane that decision picked (e.g. `claude@ffevents`) |
| `experiment_arm` | string \| null? | Routing experiment arm, when core-api reports one |

**Status meanings:**

| Status | Meaning |
|--------|---------|
| `in_progress` | Run is paused awaiting the next `submitAnswers` call. Nothing is running in the background. |
| `waiting_on_human` | A `human`-channel question is pending. The run will not advance until `submitAnswers` provides the answer. |
| `stalled` | The last turn asked nothing and did not finish the plan, or the only pending question was withdrawn with `retractQuestion`. Nothing is waiting on anyone and no call resumes it; read `stall`, then `abortRun` to close it. |
| `complete` | The run finished successfully. Call `getOutput` to retrieve the epic + stories. |
| `aborted` | The run was aborted. Call `abortRun` to record cleanup and emit the cleanup event if not already done. |

**Example:**
```bash
echo '{"method":"getRunStatus","params":{"run_id":"<run_id>"}}' \
  | npx tsx bin/minerva.ts
```
```json
{"result":{"status":"waiting_on_human","metrics":{"turns":3,"escalations":1,"auto_resolutions":2,"driver":"spawn","started_at":"2026-09-28T04:00:00.000Z"}}}
```

---

## `listRuns`

List all known runs with summary information.

**Params:** none (pass `{}`)

**Returns:**

| Field | Type | Description |
|-------|------|-------------|
| `runs` | RunSummary[] | All runs tracked in `MINERVA_HOME` |

**`RunSummary` shape:**

| Field | Type | Description |
|-------|------|-------------|
| `run_id` | string | UUID |
| `status` | string | Current status |
| `created_at` | string | ISO 8601 timestamp |

**Example:**
```bash
echo '{"method":"listRuns","params":{}}' | npx tsx bin/minerva.ts
```

---

## `getQuestions`

Get pending questions for a run, filtered by channel.

**Params:**

| Field | Type | Description |
|-------|------|-------------|
| `run_id` | string (UUID) | The run to query |
| `channel` | `"agent"` \| `"human"` | Only return questions whose enforced `channel` matches |

**Returns:**

| Field | Type | Description |
|-------|------|-------------|
| `questions` | Question[] | Pending questions on the requested channel |

**`Question` shape:**

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique question id within this run |
| `text` | string | The question text, verbatim and atomic (never batched) |
| `channel` | `"agent"` \| `"human"` | **Enforced** routing — what `submitAnswers` must use |
| `suggested_channel` | `"agent"` \| `"human"` | Escalation classifier's suggestion (not enforced) |
| `confidence` | number | 0.0–1.0 — classifier's confidence in `suggested_channel` |
| `reason` | string | Why the classifier suggested this channel |
| `status` | `"pending"` \| `"answered"` \| `"superseded"` | `superseded`: an optional envelope question left unanswered when its set closed (never returned by `getQuestions`) |
| `kind` | string? | Optional: `"single-select"`, `"multi-select"`, `"free-text"` |
| `options` | string[] \| null? | Available options (present for `single-select`/`multi-select` kinds) |
| `qid` | string? | Envelope question id — used for `answers` matching in plan defaults |
| `set_id` | string? | Open question set this question belongs to. Forked-driver envelope questions share the envelope id; a prose driver's question is a set of 1 (`set_id` = its own `id`). Absent on records written before this field |
| `required` | boolean? | Envelope questions only: whether the envelope needs an answer to this question before it closes |
| `draft` | object? | `{answer, actor, staged_at}`: the latest answer staged by [`stageAnswers`](#stageanswers), not yet submitted |
| `answer_log` | object[]? | `[{answer, actor, at}]`: every `stageAnswers` write for this question, oldest first (append-only) |
| `escalated_at` | string? | ISO 8601 — when this question was first parked on the `human` queue (see [`getMetrics`](#getmetrics)) |

!!! note "Open question sets"
    When a run parks, it records every question Minerva can know without driving another turn.
    A forked-driver envelope with several questions parks all of them at once, sharing one
    `set_id`. Answering one of them (via `submitAnswers`) does not drive a new turn until every
    `required` question of the set is answered. Prose drivers (spawn/agnostic) still
    park one question at a time, because each later gate depends on the earlier answer.

!!! note "Channel semantics"
    `getQuestions` and `submitAnswers` gate on the **enforced** `channel`, never on
    `suggested_channel`. The classifier emits `suggested_channel` + `confidence` + `reason`;
    an external policy layer owns the enforced value. In v1 (no policy layer wired), the
    enforced channel defaults to `suggested_channel`.

!!! note "Reading never counts as an escalation"
    `getQuestions` is read-only. A run's `metrics.escalations` counts each `human`-channel
    question once, when it is parked on the human queue (classified `human` at creation, or
    escalated from the `agent` queue by the auto-answer loop). Reading the same parked question
    any number of times leaves the counter unchanged.

**Example:**
```bash
echo '{"method":"getQuestions","params":{"run_id":"<run_id>","channel":"human"}}' \
  | npx tsx bin/minerva.ts
```
```json
{
  "result": {
    "questions": [{
      "id": "q-001",
      "text": "Should SSO be required for all users or opt-in per user?",
      "channel": "human",
      "suggested_channel": "human",
      "confidence": 0.92,
      "reason": "Strategic, irreversible scope decision — requires human judgment",
      "status": "pending"
    }]
  }
}
```

---

## `submitAnswers`

Submit answers to pending questions, advancing the run.

Between calls, nothing moves in the background. Within a drive call,
Minerva auto-answers routine gate questions in-process from the run's plan defaults (see
[Configuration](configuration.md)) until it hits a question with no default, the run
completes, or `max_auto_answers` (default `40`) answers have been given. With plan-defaults
mode `off`, nothing is auto-answered.

With **one** entry, the call answers that question and resumes the run.

With **several** entries, every one must belong to the run's open question set (the set
`stageAnswers` writes to). They are staged as drafts, as `stageAnswers` would. If that completes
the set, the run resumes **once** with the whole set, as `submitStaged` would, and the call
returns `{}`. If required questions are still unanswered, nothing is driven and the call returns
the `stageAnswers` result (`{run_id, staged, missing_required}`). If any entry is outside the open
set, or one question appears twice, the request is rejected with `VALIDATION_FAILED` and the run is
left unchanged. A set is accepted whole or refused whole; it is never truncated.

**Idempotent (one answer).** The question stays pending until the resumed turn has been recorded,
and a claim on the run keeps a concurrent caller out while the turn runs. Re-submitting a question
that was already answered returns `outcome: "already_resumed"` and drives no turn; a call
landing while another caller's turn is still running returns `already_resumed` too (same
question) or `claimed` (a different one). A claim left by a crashed process (dead pid on the
same host, or older than `MINERVA_RESUME_CLAIM_STALE_MS`, default 6 h) is released on the next
read, so the question is answerable again.

**Fallback when the session is gone.** If the recorded drive session no longer resolves, or
the run never recorded one, the turn is rebuilt from `state_ref` (the run's worktree): a fresh
session gets the run's original drive prompt plus the answer. The reply says
`resumed_via: "state"`. If the worktree is gone too, the call fails with `VALIDATION_FAILED`
and the question stays pending. A multi-answer set resumes through `submitStaged`, which replays
the transcript into a fresh session when the old one is gone.

If the resumed turn fails (timeout after retries, auth, routing), the error is returned and the
question goes back to `pending` with the run back in `waiting_on_human`. The same question can be
answered again with another `submitAnswers` call.

**Params:**

| Field | Type | Description |
|-------|------|-------------|
| `run_id` | string (UUID) | The run to advance |
| `channel` | `"agent"` \| `"human"` | Must match the enforced `channel` of every answered question |
| `answers` | Answer[] | One answer, or several answers that all belong to the open question set |

**`Answer` shape:**

| Field | Type | Description |
|-------|------|-------------|
| `question_id` | string | The question `id` from `getQuestions` |
| `answer` | string \| string[] | The answer text; a string array for `multi-select` questions |

**Returns (one answer):** a ResumeResult. The legacy empty `result` object is kept for older callers.

| Field | Type | Description |
|-------|------|-------------|
| `result` | `{}` | Legacy field |
| `outcome` | string | `resumed`, `already_resumed`, `stale_handle` or `claimed` |
| `run_id` | string | |
| `park_epoch` | number | The epoch this call resolved against |
| `resumed_via` | `"session"` \| `"state"`? | Present when `outcome` is `resumed` |

**Returns (several answers):** `{"result": {}}` once the run has resumed, or
`{"result": {run_id, staged, missing_required}}` when the set is still incomplete.

**Errors:**

| Code | Meaning |
|------|---------|
| `WRONG_CHANNEL` | `channel` in the request doesn't match the question's enforced `channel` |
| `NOT_FOUND` | `run_id` doesn't exist, or `question_id` is not a pending question on it |
| `VALIDATION_FAILED` | Malformed payload (e.g. `answers` empty, or an entry missing `question_id`), several answers with one outside the open question set or one question answered twice, an answer that does not fit its question, or the session is gone and the worktree cannot be rebuilt |

**Example:**
```bash
echo '{"method":"submitAnswers","params":{
  "run_id":"<run_id>",
  "channel":"human",
  "answers":[{"question_id":"q-001","answer":"Required for all users — no opt-out"}]
}}' | npx tsx bin/minerva.ts
```
```json
{"result":{"result":{},"outcome":"resumed","run_id":"<run_id>","park_epoch":1,"resumed_via":"session"}}
```

---

## `resumeOnCause`

Resume a run that is parked on **time** or a **signal**, with no answer. One turn is driven
and the run advances: it completes, parks on a new question, or fails.

`cause` must fit the open park (`getRunStatus`'s `park.reason`). Use `"time"` for an
`awaiting-time` park, once `evidence.observed_at` is at or after `not_before`. Use `"signal"`
for an `awaiting-signal` park, with `evidence.signal_key` equal to the park's `signal_key`.
Anything else, including a run parked on a question, returns `outcome: "refused"` with
`problems` and drives nothing. Answers go through `submitAnswers`. (The bundle `resumeRun`
below is a different method: it restores a parked workspace and delivers one answer.)

The same claim, idempotency and session-gone fallback as `submitAnswers` apply. A repeat of a
resume that already ran (same `park_epoch`) returns `already_resumed` without a second turn,
even after the run has moved on to a new park.

**Params:**

| Field | Type | Description |
|-------|------|-------------|
| `run_id` | string (UUID) | The run to resume |
| `cause` | `"time"` \| `"signal"` | Why the run is being resumed |
| `evidence` | object | `{observed_at, signal_key?, detail?}`: when the time passed or the signal arrived |
| `park_epoch` | number | **Required.** The epoch you read from `getRunStatus` (`park.park_epoch`). It is the idempotency key: a repeat with the same epoch returns `already_resumed`, and an epoch the run has not reached, or has left without being resumed, returns `stale_handle`. |

**Returns:** a ResumeResult: `{outcome, run_id, park_epoch}` plus `resumed_via` when `outcome`
is `resumed`, `problems` when it is `refused`, and `claimed_by` when it is `claimed`.

**Errors:**

| Code | Meaning |
|------|---------|
| `NOT_FOUND` | `run_id` doesn't exist |
| `VALIDATION_FAILED` | Malformed `cause` or `evidence`, missing `park_epoch`, or the session is gone and the worktree cannot be rebuilt |

**Example:**
```bash
echo '{"method":"resumeOnCause","params":{
  "run_id":"<run_id>",
  "cause":"time",
  "evidence":{"observed_at":"2026-10-31T18:00:00.000Z"},
  "park_epoch":2
}}' | npx tsx bin/minerva.ts
```
```json
{"result":{"outcome":"resumed","run_id":"<run_id>","park_epoch":2,"resumed_via":"session"}}
```

---

## `getOutput`

Retrieve the approved epic + stories for a completed run.

**Params:**

| Field | Type | Description |
|-------|------|-------------|
| `run_id` | string (UUID) | The run to retrieve output from |

**Returns:**

| Field | Type | Description |
|-------|------|-------------|
| `epic` | CompletedEpic | The first of the run's epics (kept for backward compatibility) |
| `epics` | CompletedEpic[] | All epics the run produced — a single plan can produce several |
| `metrics` | RunMetrics \| null | Final run metrics (see [`getRunStatus`](#getrunstatus)) |

**`CompletedEpic` shape:**

| Field | Type | Description |
|-------|------|-------------|
| `epic_id` | string | The epic's id |
| `epic_yaml` | string | Raw epic YAML in plugin-hive's native `.pHive/epics/` schema |
| `stories` | `{id, content}[]` | The epic's stories, each as raw YAML |
| `entry_name` | string | The directory or file name under `.pHive/epics/` |
| `layout` | `"nested"` \| `"flat"` | `<id>/epic.yaml` + `stories/*.yaml`, or one `NN-name.yaml` file |

**Errors:**

| Code | Meaning |
|------|---------|
| `NOT_READY` | The run is not yet `complete`. Check `getRunStatus` first. |
| `NOT_FOUND` | `run_id` doesn't exist |

**Example:**
```bash
echo '{"method":"getOutput","params":{"run_id":"<run_id>"}}' \
  | npx tsx bin/minerva.ts
```

---

## `abortRun`

Explicitly abort a run. Records a `CleanupLedgerRecord` and emits a `cleanup_needed` event.
**Does not delete the workspace** — that is an external GC's responsibility.

Natural run completion (the final `submitAnswers` that closes a run) triggers the same ledger
write and event as a side effect.

**Params:**

| Field | Type | Description |
|-------|------|-------------|
| `run_id` | string (UUID) | The run to abort |

**Returns:** an empty object on success, wrapped the same way as `submitAnswers`. Idempotent:
aborting an already `complete` or `aborted` run records nothing new.

**Example:**
```bash
echo '{"method":"abortRun","params":{"run_id":"<run_id>"}}' \
  | npx tsx bin/minerva.ts
```
```json
{"result":{"result":{}}}
```

---

## `retractQuestion`

Withdraw a pending question that is not a question: turn output such as "Idle, no new task" that
parked the run. The question is kept on the record with status `retracted` and the reason; it is
never deleted. When no pending question is left the run becomes `stalled`; otherwise it stays
parked on the rest of its set. An answer submitted to a retracted question gets `stale_handle`.

A question records how it was read in `extraction`: `parsed` when the model returned it in the
classification schema, `passthrough` when the turn's raw output was used because nothing could be
parsed (always with `confidence: 0`). `minerva report` lists runs parked only on passthroughs as
suspect parks.

**Params:**

| Field | Type | Description |
|-------|------|-------------|
| `run_id` | string (UUID) | The parked run |
| `question_id` | string | The pending question to withdraw |
| `reason` | string | Why it is not a question. Required, kept on the record |
| `actor` | string? | Who withdrew it (default `operator`) |

**Returns:** `{run_id, question_id, status, retraction: {actor, at, reason}, pending_questions}`.
Idempotent: retracting an already retracted question returns its stored retraction.

**Errors:**

| Code | Meaning |
|------|---------|
| `VALIDATION_FAILED` | `question_id` or `reason` is missing or empty |
| `NOT_FOUND` | The run or the question doesn't exist |
| `NOT_READY` | The run is `complete` or `aborted`, the question is not pending, or a resume is in flight |

**Example:**
```bash
npx tsx bin/minerva.ts retract --run <run_id> --question q-1 --reason "status line, asks nothing"
```

---

## `getMetrics`

Summarize planning KPIs across every run in `MINERVA_HOME`, grouped overall, by driver, and by
route lane. Read-only. It reads only the local run records (standalone-first), never the
network.

**Params:** none (pass `{}`)

**Returns:**

| Field | Type | Description |
|-------|------|-------------|
| `generated_at` | string | ISO 8601 timestamp of this summary |
| `skipped_records` | number | Run records that could not be parsed and were left out |
| `overall` | MetricsGroup | Every run |
| `by_driver` | `{[driver]: MetricsGroup}` | Keyed by `metrics.driver` (`spawn`, `forked`, or an agnostic runtime such as `opencode`) |
| `by_lane` | `{[lane]: MetricsGroup}` | Keyed by `metrics.lane`: the lane the run's first driver turn ran on (core-api's `chosen_lane`, or `"<cli>:<model>"` when there was no routing decision) |

Runs recorded before a field existed are grouped under `"unknown"`. A legacy run with no captured
lane falls back to `metrics.chosen_lane`, then to its frozen `plan_runtime:plan_model`, when present.

**`MetricsGroup` shape:**

| Field | Type | Description |
|-------|------|-------------|
| `runs` | number | Runs in the group |
| `by_status` | `{in_progress, waiting_on_human, stalled, complete, aborted}` | Run count by current status |
| `completion_rate` | number \| null | `complete / (complete + aborted)`. In-flight runs are excluded. `null` until a run in the group finishes |
| `turns` | Distribution | Driver turns per run |
| `escalations` | Distribution | Human-queue escalations per run (counted once per question) |
| `auto_resolutions` | Distribution | Questions answered from pre-baked defaults per run |
| `time_to_spec_ms` | Distribution | Start-to-finalization wall clock, over **complete** runs only |

**`Distribution` shape:** `{median, p90}`, nearest-rank percentiles, so each is an observed
value. Both are `null` when the group has no samples.

**Example:**
```bash
echo '{"method":"getMetrics","params":{}}' | npx tsx bin/minerva.ts
# or, pretty-printed:
npx tsx bin/minerva.ts metrics
```
```json
{
  "result": {
    "generated_at": "2026-09-28T12:00:00.000Z",
    "skipped_records": 0,
    "overall": {
      "runs": 3,
      "by_status": {"in_progress": 0, "waiting_on_human": 1, "stalled": 0, "complete": 2, "aborted": 0},
      "completion_rate": 1,
      "turns": {"median": 3, "p90": 5},
      "escalations": {"median": 1, "p90": 1},
      "auto_resolutions": {"median": 2, "p90": 4},
      "time_to_spec_ms": {"median": 184000, "p90": 412000}
    },
    "by_driver": {"spawn": {"runs": 3, "...": "same MetricsGroup shape"}},
    "by_lane": {"claude@ffevents": {"runs": 3, "...": "same MetricsGroup shape"}}
  }
}
```

!!! note "Lifecycle telemetry"
    Separately from these per-run aggregates, every driver (`spawn`, `forked`)
    appends `driver_started` / `driver_succeeded` / `driver_failed` JSONL events to
    `<MINERVA_HOME>/events/`. Each event carries `driver`; `driver_succeeded` also carries
    `lane` when the turn resolved a route.

---

## `parkRun`

Export a waiting run by UUID. Set `out` to choose a bundle directory. The workspace
branch is pushed by default. Use `push: false` only when portability is unnecessary
or the recorded workspace commit is already available to the destination.
Returns `run_id`, `bundle_path`, `workspace`, `pending_questions` and `transcript_turns`.

## `stageAnswer`

Provide `run_id`, `question_id`, `channel` and `answer` (a string or array of
strings). Stages one answer without a driver turn, through the same write as
`stageAnswers`: it sets the question's `draft` (actor: the channel), appends to its
`answer_log`, and applies the same validation. The question must be pending on that
channel and in the open question set. `questions.yaml` is rewritten so the question's
`answer` shows the draft. Returns `{run_id, question_id}`.
Errors: `NOT_FOUND` (no pending question in the open set), `WRONG_CHANNEL`,
`VALIDATION_FAILED` (malformed params or an answer that does not fit), `NOT_READY` (the run is
not waiting, or is claimed for resume).

## `stageAnswers`

Record answers and edits against a parked run's **open question set** without advancing it.
Call it any number of times, from any surface: nothing is driven until an explicit submit.

**Params:**

| Field | Type | Description |
|-------|------|-------------|
| `run_id` | string (UUID) | A `waiting_on_human` run |
| `channel` | `"agent"` \| `"human"` | Must match each question's enforced `channel` |
| `answers` | `[{question_id, answer}]` | One or more entries, each for a different pending question of the open set. `question_id` is Minerva's id (`q-N`) or the envelope `qid` |
| `actor` | string? | Who gave the answers. Defaults to the channel |

`answer` must fit the question: a non-empty string for free-text (and prose questions), one of
`options` for `single-select`, a non-empty array of distinct `options` for `multi-select`.

**Returns:** `{run_id, staged, missing_required}`. `staged` lists the Minerva ids written;
`missing_required` lists the open set's required questions that still have no `draft`
(a prose question counts as required).

Each write sets the question's `draft` to `{answer, actor, staged_at}` (a later call replaces it)
and appends `{answer, actor, at}` to its `answer_log`, which is never rewritten. It never changes
a question's or the run's `status`, and never drives a turn. The run record's `draft` is the one
store of staged answers: `stageAnswer`, `stageAnswers` and plan defaults (actor `defaults`) all
write it, and an existing `questions.yaml` is rewritten to show each draft as the question's
`answer`.

**Errors** (the whole call is rejected and the record is left unchanged):

| Code | When |
|------|------|
| `NOT_FOUND` | No run, or a `question_id` is not a pending question of the open set |
| `WRONG_CHANNEL` | A question is on the other channel |
| `VALIDATION_FAILED` | The run is not `waiting_on_human`, the params are malformed, an answer does not fit its question, or one question appears twice |
| `NOT_READY` | The run is claimed for resume |

**Example:**
```bash
echo '{"method":"stageAnswers","params":{"run_id":"<run_id>","channel":"human","actor":"consus","answers":[{"question_id":"q-1","answer":"SQLite"},{"question_id":"db-host","answer":["fly","render"]}]}}' \
  | npx tsx bin/minerva.ts
```
```json
{"result":{"run_id":"<run_id>","staged":["q-1","q-2"],"missing_required":["q-4"]}}
```

## `stageEdit`

Provide `run_id`, `question_id`, `channel`, a relative plan-state `path` and string
`content`. Writes the file without a driver turn and returns `{run_id, question_id}`.
For a portable run this writes to the bundle's `plan-state/`.

## `submitStaged`

Provide either the local `run_id` or a copied `bundle` directory. Submits the run's
**open question set** and continues once with one driver call, whichever staging call
recorded the answers.

Each open question is answered from its `draft`. An `answer` in `questions.yaml` that differs
from the draft is a hand edit: it wins, and is appended to `answer_log` with actor `file`.
Every required question (a prose question counts as required) must have an answer. Otherwise
the call is rejected with `VALIDATION_FAILED` naming the missing ids, and neither the run record
nor `questions.yaml` changes. Optional questions with no answer stay unanswered.

On success each answered question records its `answer`. If the driver call fails, every
question goes back to `pending` with its draft intact and the run goes back to
`waiting_on_human`, so a second `submitStaged` can retry.

Returns `{run_id, status, resumed_from?}`. With a bundle, `force: true` takes over
an existing resume lease. `resumed_from` reports `session` or `replay` when known.
`status` tells the outcomes apart: `complete` when the plan finished, `waiting_on_human` when
the run parked on a new question set (read it with `getQuestions`).

**Example:**
```bash
echo '{"method":"submitStaged","params":{"run_id":"<run_id>"}}' \
  | npx tsx bin/minerva.ts
```
```json
{"result":{"run_id":"<run_id>","status":"waiting_on_human","resumed_from":"session"}}
```

## `resumeRun`

Provide either `run_id` or `bundle`, a `channel` and exactly one
`answers: [{question_id, answer}]` entry. Restores the workspace and continues
with that answer. Returns `{run_id, status, resumed_from?}`. `force: true`
takes over an existing resume lease.

## `listPending`

Read the board feed from the current `MINERVA_HOME`. The default includes runs
waiting for input. Pass `all: true` to include every status. Returns
`{runs, skipped}`. Each run includes `run_id`, `status`, `created_at`,
`bundle_path`, `parked_at` and pending `questions` from both channels (full
question objects, as `getQuestions` returns them, including `set_id`, `required` and `draft`).
The two bundle fields are null when there is no current bundle. `skipped`
counts unreadable run records.

## `startHiveBridge`

Runs a plugin-hive skill headless and, when it stops on a question envelope, parks that envelope
on a Pantheon ticket through core-api's feed (PANT-1255). One skill turn, no provider session.

**Params:**

| Field | Type | Description |
|-------|------|-------------|
| `cwd` | string | Absolute path of the skill's workspace |
| `ticket_id` | string | The run's ticket (id or identifier) |
| `skill_prompt` | string | The skill-invocation prompt. Stored, and re-issued verbatim on every resume |
| `questions_dir` | string? | Envelope dir relative to `cwd`. Default `.pHive/questions` |

The envelope's unanswered questions go to `POST /api/feed/questions` with
`run_ref: {runner: "minerva-hive", run_id: <envelope id>}` and qids namespaced
`<envelope id>/<qid>`. The bridge keeps its record in `<cwd>/.minerva/hive-feed-bridge/<ticket>.json`.
It calls no other route: never `/api/events/decisions`, Consus or the seed repo, so it creates no
planning seed. Set `MINERVA_HIVE_PLUGIN_DIR` (until plugin-hive#341 ships): without it the skill writes
no envelope, and the result carries a `warning`.

**Returns:** `{outcome, ticket_id, park_epoch, ...}`. `outcome` is `parked` (with `envelope_id` and
`qids`), `already_parked` (this ticket already waits on that envelope; the skill is not run again),
`complete` (the skill finished with no question) or `claimed` (another process holds the ticket).

**Example:**
```bash
echo '{"method":"startHiveBridge","params":{"cwd":"/work/repo","ticket_id":"PANT-1255","skill_prompt":"/hive:kickoff plan the widget"}}' \
  | npx tsx bin/minerva.ts
```
```json
{"result":{"outcome":"parked","ticket_id":"PANT-1255","park_epoch":1,"envelope_id":"kickoff-e1","qids":["kickoff-e1/q1"]}}
```

## `resumeHiveBridge`

Run this when the ticket comes back after an answer (submitting the question ticket moves it to
`todo`, which re-runs its agent). It reads the ticket's question state once per call. When the
answers are submitted it writes each `answer`, and `status: answered`, onto the envelope, records
the claim, and re-invokes the stored `skill_prompt` exactly once. The skill continues from its own
on-disk state. If it parks again the next envelope is raised on the same ticket (`park_epoch` + 1).

**Params:** `cwd`, `ticket_id`, `questions_dir?`, as for `startHiveBridge`.

**Returns:** `{outcome, ticket_id, park_epoch, ...}`:

| `outcome` | Meaning |
|-----------|---------|
| `parked` / `complete` | Resumed once; the skill parked on its next envelope, or finished |
| `waiting` | Not submitted yet; `open_qids` lists questions with no answer. Nothing ran |
| `already_resumed` | This park was already resumed. Nothing ran |
| `stale_handle` | The envelope is gone or no longer pending, or the ticket now carries another envelope's questions (`reason`) |
| `refused` | A submitted answer is missing or a required question would stay open (`problems`) |
| `claimed` | Another resume of this ticket is running |

A multi-select answer is read as a JSON array of option labels, or as a single label.

**Example:**
```bash
echo '{"method":"resumeHiveBridge","params":{"cwd":"/work/repo","ticket_id":"PANT-1255"}}' \
  | npx tsx bin/minerva.ts
```
```json
{"result":{"outcome":"complete","ticket_id":"PANT-1255","park_epoch":1}}
```

The CLI form is `minerva hive-bridge start|resume|status --ticket <id> [--cwd <dir>] [--prompt <text>]`.

## The stage and submit commands

The CLI wraps the stage/submit methods for surfaces that would rather run a command than speak
JSON over stdin. Each command prints the ABI envelope as JSON and exits `0` on success (staged,
listed or resumed) or `1` with the error `code` in the envelope.

```bash
# Stage one answer (stageAnswer), or one with an actor (stageAnswers)
minerva answer --run <run_id> --question q-1 --answer "SQLite" [--channel human|agent] [--actor NAME]
# Stage a batch from a file (stageAnswers)
minerva answer --run <run_id> --answers-file answers.json [--channel human|agent] [--actor NAME]
# The open set with set_id, required and each question's latest draft (getQuestions)
minerva questions --run <run_id> [--channel human|agent] [--json]
# Every parked run with the same per-question fields (listPending)
minerva pending [--all] [--json]
# Submit the whole open set once (submitStaged)
minerva submit (--run <run_id> | --bundle <dir>) [--force]
```

`--channel` defaults to `human`. `minerva submit` also writes one line to stderr with the new
status, e.g. `Run <run_id>: complete`, or `Run <run_id>: waiting_on_human (parked on a new
question set: ...)` when the driver raised more questions.

### The answers file

`--answers-file` takes the `stageAnswers` params without `run_id` and `channel`:

| Field | Type | Description |
|-------|------|-------------|
| `answers` | `[{question_id, answer}]` | Non-empty. `answer` is a string, or an array of strings for `multi-select` |
| `actor` | string? | Who gave the answers. `--actor` overrides it; both default to the channel |

Any other field, an empty `answers` array, or an entry without a string `question_id` and a
string or string-array `answer` is rejected with `VALIDATION_FAILED` before the run is read.
`stageAnswers` then checks each entry against the open set as usual.

**Example** (`answers.json`):
```json
{"answers":[{"question_id":"q-4","answer":"Postgres later"}],"actor":"consus"}
```
```bash
minerva answer --run <run_id> --answers-file answers.json
```
```json
{"result":{"run_id":"<run_id>","staged":["q-4"],"missing_required":[]}}
```

`minerva-plan` reports the same fields when it exits `2`: each entry of `pending_questions` has
`id`, `text`, `channel`, `set_id`, `required` and `draft`.

## The `minerva report` command

`minerva report` is a CLI command rather than an ABI method. It is read-only and offline, reads only
`MINERVA_HOME`, and never writes, moves or deletes anything (it does not even create a missing home).
`--output json` (or `--json`) prints one object that a caller such as a Pantheon adapter can parse.
The default text view and `--output html` (`--html`, a single self-contained file on stdout) render
that same object.

```bash
npx tsx bin/minerva.ts report --output json --stale-hours 6
```

| Field | Type | Description |
|-------|------|-------------|
| `report_format` | number | Shape version of this object (currently `1`) |
| `generated_at` | string | ISO 8601 |
| `stale_threshold_hours` | number | `--stale-hours` (default `6`) |
| `instance` | object | `home`, `home_exists`, `host`, `cli_version`, `default_driver` (`MINERVA_DRIVER`, else `spawn`), `drivers_used`, `runtimes_used`, `lanes_used` |
| `runs` | object | `total`, `by_status` (as stored), `by_effective_status` (with stale `in_progress` runs moved to `stuck`), `newest_created_at`, `unreadable: [{run_id, error}]` |
| `parked` | ReportRun[] | Every `waiting_on_human` run that is not a suspect park |
| `suspect_parks` | ReportRun[] | `waiting_on_human` runs whose every open question is suspect: a raw passthrough that was never parsed as a question |
| `stalled` | ReportRun[] | Every `stalled` run, with its `stall` |
| `stuck` | ReportRun[] | Every `in_progress` run idle longer than the threshold |
| `disk` | object | `workspaces_on_disk`, `workspaces_missing`, `workspace_bytes` (`null` with `--skip-bytes`), `ledger_entries`, `ledger_malformed_lines`, `ledger_unconsumed` (ledger entries whose workspace is still on disk), `terminal_without_ledger` (run ids) |
| `attention` | object | `unanswered_questions`, `parked_runs`, `suspect_parks`, `stalled_runs`, `stuck_runs`, `sessionless_runs` (open runs with neither a session nor a transcript to replay), `unreadable_runs`, `unconsumed_cleanup_signals` |
| `all_runs` | ReportRun[] | Every readable run |

A **ReportRun** has `run_id`, `status`, `effective_status` (`stuck` or the stored status), `created_at`, `age_hours`,
`last_touched_at` / `idle_hours` (the newest mtime of `run.yaml`, `transcript.jsonl` and the run
directory), `driver`, `runtime`, `lane`, `tool_id`, `target_repo`, `session_present`,
`transcript_turns`, `workspace_path`, `workspace_on_disk`, `workspace_bytes`, `in_cleanup_ledger`,
`park_bundle`, `open_questions: [{id, text, channel, required, escalated_at, confidence, extraction, suspect}]`,
`suspect_park`, `stall` and `resume: {kind, continues_from, command}`. A suspect park's `resume` also carries
`retract_command`. `kind` is `answer` (answer the open question),
`resume-stuck` (nothing will move it; `command` is the `abortRun` call) or `none`. `continues_from`
is `session`, `replay` (from the transcript) or `none`. A stuck run also carries `stuck_reason`.

## Error codes

Closed enum — all possible codes:

| Code | When |
|------|------|
| `NOT_FOUND` | `run_id` doesn't exist in `MINERVA_HOME` |
| `VALIDATION_FAILED` | Malformed request — missing required fields, invalid `run_id` (must be UUID-shaped), etc. Also `submitStaged` (or a multi-answer `submitAnswers`) with a required question of the open set unanswered, naming the missing ids |
| `WRONG_CHANNEL` | `submitAnswers` `channel` doesn't match the question's enforced `channel` |
| `NOT_READY` | `getOutput` called before the run is `complete`; staging against a run that is not waiting or is claimed for resume |
| `UPSTREAM_ERROR` | An upstream dependency (e.g. Heimdall routing) failed |
| `UNKNOWN_METHOD` | Method name not recognized, or an unexpected internal error |
