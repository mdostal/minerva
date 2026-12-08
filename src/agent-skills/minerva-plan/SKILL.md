---
name: minerva-plan
description: Drive Minerva's headless idea-to-spec engine end to end -- start a run, answer its questions on the right channel, and fetch the finished epic+stories. Use whenever you need to turn a raw idea/requirement into a dependency-tracked, planned spec, or when you're resuming a run that's already parked waiting for an answer.
---

# Minerva Plan

Minerva turns a raw idea into an **approved, planned spec** — an epic with dependency-tracked
stories — autonomously and headlessly. It never guesses or fabricates an answer to advance itself
(**No Autonomous Progress**): a run waiting for input continues only when you explicitly submit a real
answer. Reading its status never advances it.

Call it via the `minerva` MCP tools (`startRun`, `getRunStatus`, `listRuns`, `getQuestions`,
`submitAnswers`, `getOutput`, `abortRun`, `capabilities`) — registered by `minerva agent init`.
If those tools aren't available, Minerva also speaks the identical contract as a JSON-over-stdio
subprocess ABI (`echo '{"method":"startRun","params":{...}}' | npx tsx bin/minerva.ts`) — same
methods, same shapes, either way.

## The loop

1. **Start:** `startRun({idea: "<the requirement, as free text>"})` → `{run_id}`.
2. **Read both channels once:** `getQuestions({run_id, channel: "agent"})` and
   `getQuestions({run_id, channel: "human"})`. `startRun` and `submitAnswers` return once the
   run has parked or finished, so one read after each is enough; reading again in a loop tells
   you nothing new.
   - **`agent`-channel questions** are routine, low-stakes gates (tech-stack confirmations, sign-off
     prompts, etc.) — you're expected to answer these yourself, using your own judgment and
     whatever context you already have about the task.
   - **`human`-channel questions** are genuine strategic decisions. **Do not answer these
     yourself, and never guess on the human's behalf.** Surface the question's text to your own
     user/operator, then submit exactly their real answer. Do not wait for it in a loop: hand
     the question to your host's park and end your turn. Under Pantheon the question goes to
     the board feed, the answer raises a signal on the parked ticket, and you are woken to
     submit it.
3. **Answer:** `submitAnswers({run_id, channel, answers: [{question_id, answer}]})` — `answer` is
   a string for single-select/free-text questions, an array of strings for multi-select.
4. **Repeat** steps 2–3 until `getRunStatus({run_id})` reports `status: "complete"` (or
   `"aborted"`).
5. **Fetch the result:** `getOutput({run_id})` → the approved `epic` (+ `stories`), plus
   `plan_artifacts`: the plan files Minerva wrote (`paths`, relative to `workspace_path`) and the
   `branch` they sit on. Fails with `NOT_READY` if the run hasn't reached `"complete"` yet — never
   returns a partial artifact, so don't retry-and-hope; check `getRunStatus` first.

## Running under Pantheon: you check out, you commit, you push

Minerva's job is narrow: it plans and files stories. Under Pantheon (a core-api URL such as
`PANTHEON_API_URL` is set, or `MINERVA_GIT_SIDE_EFFECTS=off`) it **does not clone, fetch, commit or
push**. The runtime agent running it — you — does the git work, following the git flow: work off
`dev`, merge only, never rebase, never force-push, never push to `dev` or `main` directly.

1. **Check out the target repo first.** `multica repo checkout <repo-url>` (it gives you a checkout
   on a dedicated branch off `dev`). Create the ticket branch there and push it before anything
   else: `git checkout -b <ticket-id>-<slug>` then `git push -u origin <ticket-id>-<slug>`.
2. **Plan against that local path.** `startRun({idea, target_repo: "<absolute checkout path>"})`,
   or headless: `bin/minerva-plan --ticket <id> --target-repo <absolute checkout path>
   --file-to-multica --json`. Pass a path, not `owner/repo` or a URL: with git side effects off a
   slug or URL is refused, because Minerva would have to clone it.
3. **Read what was written.** `plan_artifacts` (from `getOutput`, or the `minerva-plan --json`
   result) gives `workspace_path` (a git worktree of your checkout), `branch` (`run/<run_id>`) and
   `paths`. `committed: false` means the files are on disk, uncommitted.
4. **Commit the plan on the run branch**, only the reported paths:
   `git -C <workspace_path> add -- <paths...>` then
   `git -C <workspace_path> commit -m "plan(<TICKET>): <epic title>"`.
5. **Merge it into the ticket branch and push that branch.** In the checkout, on the ticket branch:
   `git merge run/<run_id>` (the run branch is a local branch of the same repo), then
   `git push origin <ticket-id>-<slug>`. To pick up new work on `dev`, `git merge origin/dev` —
   never rebase.
6. **Open the pull request against `dev`** and link it on the ticket. Don't merge it yourself.

Standalone (no Pantheon env), Minerva keeps the old behavior as an opt-in default: it clones a
slug/URL target on demand and commits and pushes the plan itself. Set `MINERVA_GIT_SIDE_EFFECTS=on`
or `off` to choose explicitly. Harness setup (`minerva agent init`) is install-time only; no run
does it.

## Pause and hand off

Use `listPending` (CLI: `minerva pending --json`) to find waiting runs and their
questions. Use `parkRun` to export the bundle, then `stageAnswer` and `stageEdit`
to record input without advancing the run. Use `submitStaged` only when the
caller is ready to continue. For a human-channel question, stage the human's
actual answer. On another instance, pass the copied bundle directory to
`submitStaged`. An operator can also fill in `answer:` under `pending:` in the
bundle's `questions.yaml` and run `minerva submit --bundle DIRECTORY`.

## When to use

- Turning an idea/ticket/requirement into a real, dependency-tracked epic + stories.
- Resuming a run you (or another session) started earlier and left parked — `listRuns` to find
  it, then pick back up at step 2 above. Runs persist on disk; nothing times out into a guess.

## When NOT to use

- You already have a real human's answer to a pending `human`-channel question in hand and just
  need to submit it — skip straight to `submitAnswers` (step 3), no need to re-read this skill.
- You're tempted to answer a `human`-channel question yourself because the human seems slow to
  respond, or the answer seems "obvious" — don't. That's exactly the guess this skill exists to
  prevent. Wait for a real answer, or `abortRun` if the run genuinely needs to be abandoned.
- You need Minerva to *build/execute* the planned stories — it only plans. A completed run's
  output hands off to whatever executes stories in your setup (in the Pantheon, that's `Auriga`
  routing to the execution swarm); Minerva's job ends at `getOutput`.

## Example

```
startRun({idea: "add SSO to the billing app"}) -> {run_id: "abc123"}
getQuestions({run_id: "abc123", channel: "agent"}) -> {questions: [{id: "q-1", text: "Use the existing OAuth provider or add a new one?", ...}]}
# routine, technical -- answer it yourself
submitAnswers({run_id: "abc123", channel: "agent", answers: [{question_id: "q-1", answer: "existing provider"}]})
getQuestions({run_id: "abc123", channel: "human"}) -> {questions: [{id: "q-2", text: "Should SSO be mandatory or optional for existing users?", ...}]}
# strategic -- ask your user, do not guess
# ... user replies "optional, for now" ...
submitAnswers({run_id: "abc123", channel: "human", answers: [{question_id: "q-2", answer: "optional, for now"}]})
getRunStatus({run_id: "abc123"}) -> {status: "complete"}
getOutput({run_id: "abc123"}) -> {epic: {...}, epics: [...], plan_artifacts: {workspace_path, branch, paths, committed, pushed}}
```
