// Output Emitter (REQ-04) — detects when plugin-hive's own kickoff+plan skill has written its
// epic+stories artifact into the run's workspace, and serves it via getOutput.
//
// Design note: Minerva does NOT construct a separate epic+stories representation. plugin-hive's
// /plan skill writes its epic+stories artifact directly into the workspace as part of its own
// normal operation (confirmed empirically -- a headless driven session with --permission-mode
// bypassPermissions genuinely uses its Write tool against the real filesystem). So "the run
// reaches its final gate" is detected as a filesystem fact -- epic artifacts appearing under the
// workspace's .pHive/epics/ -- not a self-reported "I'm done" signal from the model, which would
// be one more thing that could be unreliable or unparseable.
//
// Two on-disk epic layouts are detected (2026-07-27, both observed empirically from real runs):
//
//   NESTED  -- .pHive/epics/<epic-id>/epic.yaml  +  .pHive/epics/<epic-id>/stories/*.yaml
//   FLAT    -- .pHive/epics/NN-name.yaml         (one file per epic, with `stories:` embedded)
//
// plugin-hive's /plan documents the NESTED form, but real headless runs (e.g. the Votum seed that
// produced a 7-epic / 34-story plan under ~/.minerva/runs/8f88cba8.../workspace) wrote the FLAT
// form: seven `.pHive/epics/0N-*.yaml` files, each carrying its own `stories:` list inline. The
// old detector only understood NESTED, so those runs were never marked complete and their stories
// were never auto-filed to Multica. This module now understands BOTH, and -- because a single plan
// legitimately produces MANY epics (7 here) -- returns ALL of a run's own epics, not just the
// first, so every story from every epic gets filed.

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

import { join, relative } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { MinervaError } from "./errors.ts";
import { finalizeRunMetrics, isTerminalStatus, mutateRunRecord, readRunRecord, type RunRecord } from "./run-manager.ts";
import { recordCleanup } from "./cleanup-ledger.ts";
import { PLUGIN_HIVE_TOOL, baseBranchForRecord, toolForRecord, type CompletionDetector } from "./tool-descriptor.ts";
import { gitSideEffects, gitSideEffectsEnabled, gitSideEffectsOffReason, type GitSideEffects } from "./git-side-effects.ts";

// The plugin-hive layout (.pHive/epics + .claude/worktrees) is the default detector; a run's own
// tool descriptor (tool-descriptor.ts) can supply another.
const DEFAULT_DETECTOR: CompletionDetector = PLUGIN_HIVE_TOOL.completion_detector;
const DEFAULT_EPICS_DIR = DEFAULT_DETECTOR.epics_dir;

export interface CompletedEpic {
  epic_id: string;
  epic_yaml: string;
  stories: Array<{ id: string; content: string }>;
  // The literal directory entry under .pHive/epics/ this epic was read from -- the dir name
  // (nested) or the `NN-name.yaml` file name (flat). This is what run-manager's baseline snapshot
  // records (readdirSync entries), so it -- not the possibly-different internal `id:` -- is what
  // baseline exclusion and the .gitignore repair key off.
  entry_name: string;
  layout: "nested" | "flat";
}

// Parse one FLAT epic file (`.pHive/epics/NN-name.yaml` with an embedded `stories:` list) into a
// CompletedEpic. The epic id is the file's own `id:` field (its canonical id, e.g.
// `domain-model-store` for `01-domain-model-store.yaml`), falling back to the file name without
// its numeric prefix stripping / extension. Each embedded story is re-serialized to standalone
// YAML so downstream `storyToIssueFields` can parse its `title:` exactly as it does a nested
// story's own YAML file. Returns null if the file is unparseable or clearly not an epic (no
// `stories:` and no `id:`/`title:`), so a stray non-epic .yaml never trips false completion.
function parseFlatEpic(root: string, epicsRel: string, entryName: string, baselineIds: Set<string>): CompletedEpic | null {
  const filePath = join(root, epicsRel, entryName);
  const epicYaml = readFileSync(filePath, "utf8");
  let parsed: any;
  try {
    parsed = parseYaml(epicYaml);
  } catch {
    return null; // not valid YAML -- not an epic artifact

  }
  if (!parsed || typeof parsed !== "object") return null;
  const hasStories = Array.isArray(parsed.stories);
  if (!hasStories && typeof parsed.id !== "string" && typeof parsed.title !== "string") {
    return null; // doesn't look like an epic at all
  }

  const fileBase = entryName.replace(/\.ya?ml$/i, "");
  const epicId = typeof parsed.id === "string" && parsed.id.trim().length > 0 ? parsed.id.trim() : fileBase;

  const rawStories: any[] = hasStories ? parsed.stories : [];
  const stories = rawStories.map((s, i) => {
    const storyId =
      s && typeof s.id === "string" && s.id.trim().length > 0 ? s.id.trim() : `${epicId}-story-${i + 1}`;
    // Re-serialize the embedded story object to YAML so it is a first-class, parseable story
    // document (title, acceptance, points, ...) identical in shape to a nested stories/*.yaml.
    const content = s && typeof s === "object" ? stringifyYaml(s) : String(s ?? "");
    return { id: storyId, content };
  });

  return { epic_id: epicId, epic_yaml: epicYaml, stories, entry_name: entryName, layout: "flat" };
}

// Parse one NESTED epic dir (`.pHive/epics/<id>/epic.yaml` + `stories/*.yaml`) into a CompletedEpic.
function parseNestedEpic(root: string, epicsRel: string, entryName: string): CompletedEpic | null {
  const epicDir = join(root, epicsRel, entryName);
  const epicYamlPath = join(epicDir, "epic.yaml");
  if (!existsSync(epicYamlPath)) return null;

  const storiesDir = join(epicDir, "stories");
  const storyFiles = existsSync(storiesDir) ? readdirSync(storiesDir).filter((f) => f.endsWith(".yaml")) : [];

  return {
    epic_id: entryName,
    epic_yaml: readFileSync(epicYamlPath, "utf8"),
    entry_name: entryName,
    layout: "nested",
    stories: storyFiles.map((f) => ({
      id: f.replace(/\.yaml$/, ""),
      content: readFileSync(join(storiesDir, f), "utf8"),
    })),
  };
}

// Bug fix (2026-07-26, real regression): `baselineIds` is the set of directory-entry names under
// .pHive/epics/ that already existed in the workspace at allocation time (run-manager.ts's
// `baseline_epic_ids`, snapshotted from the target repo's base branch before any turn runs). Any
// entry in that set is a pre-existing, already-shipped epic inherited from the base branch -- never
// this run's own output -- and must be skipped even though it has a completely real epic artifact
// on disk. Matching is on the readdirSync entry name (dir name for nested, `NN-name.yaml` for
// flat), exactly what snapshotEpicIds records.
//
// Returns ALL of this run's own epics found directly under `root`, in readdirSync order (stable,
// numeric-prefixed for flat plans). A single /plan run legitimately produces multiple epics.
function findCompletedEpicsUnder(root: string, epicsRel: string, baselineIds: Set<string>): CompletedEpic[] {
  const epicsDir = join(root, epicsRel);
  if (!existsSync(epicsDir)) return [];

  const found: CompletedEpic[] = [];
  for (const entry of readdirSync(epicsDir).sort()) {
    if (baselineIds.has(entry)) continue;
    const entryPath = join(epicsDir, entry);
    let st: import("node:fs").Stats;
    try {
      st = statSync(entryPath);
    } catch {
      continue;
    }
    let epic: CompletedEpic | null = null;
    if (st.isFile() && /\.ya?ml$/i.test(entry)) {
      epic = parseFlatEpic(root, epicsRel, entry, baselineIds); // FLAT: NN-name.yaml with embedded stories
    } else if (st.isDirectory()) {
      epic = parseNestedEpic(root, epicsRel, entry); // NESTED: <id>/epic.yaml + stories/*.yaml
    }
    if (epic) found.push(epic);
  }
  return found;
}

// Real finding (wire-driver-selection story): `claude --bg` auto-creates its own git worktree
// under <workspacePath>/.claude/worktrees/<random-name>/ whenever workspacePath is inside a git
// repo -- which every Minerva workspace always is (AD-3). Turns driven that way (the retired SubagentDriver, PANT-2082) therefore
// wrote their epic artifacts there, not directly under workspacePath, unlike SpawnDriver's `-p`
// calls. Search both locations so completion detection is driver-agnostic: try workspacePath
// directly first (SpawnDriver's case, and the common case), then any auto-created worktrees.
//
// Returns ALL of the run's own epics across both locations, de-duplicated by epic_id (an epic can
// legitimately appear only once; dedup guards against the same worktree being scanned twice).
// `baselineIds` defaults to an empty set (backward compatible for fresh_init workspaces).
// `detector` is the run's tool's completion detector (tool-descriptor.ts); the default is the
// plugin-hive layout, where the epics dir is .pHive/epics and the worktree root .claude/worktrees.
export function findCompletedEpics(
  workspacePath: string,
  baselineIds: Set<string> = new Set(),
  detector: CompletionDetector = DEFAULT_DETECTOR,
): CompletedEpic[] {
  const collected: CompletedEpic[] = [...findCompletedEpicsUnder(workspacePath, detector.epics_dir, baselineIds)];

  for (const rootRel of detector.worktree_roots) {
    const worktreesDir = join(workspacePath, rootRel);
    if (!existsSync(worktreesDir)) continue;
    for (const worktreeName of readdirSync(worktreesDir).sort()) {
      collected.push(...findCompletedEpicsUnder(join(worktreesDir, worktreeName), detector.epics_dir, baselineIds));
    }
  }

  const seen = new Set<string>();
  const deduped: CompletedEpic[] = [];
  for (const e of collected) {
    if (seen.has(e.epic_id)) continue;
    seen.add(e.epic_id);
    deduped.push(e);
  }
  return deduped;
}

// Backward-compatible singular accessor: the FIRST of this run's own epics, or null. Retained for
// callers/tests that only need "did a plan complete" / a representative epic. Completion detection
// and story filing use findCompletedEpics (plural) so multi-epic plans file every story.
export function findCompletedEpic(workspacePath: string, baselineIds: Set<string> = new Set()): CompletedEpic | null {
  return findCompletedEpics(workspacePath, baselineIds)[0] ?? null;
}

// Bug fix (2026-07-26, real regression): a live Minerva run against a real target_repo genuinely
// produced a new, well-targeted epic, but the workspace's own .gitignore blanket-ignores
// `.pHive/epics/*` with a per-epic allowlist that plugin-hive's own /plan skill is supposed to add
// as part of its own step 0b -- that step apparently did not run in this headless path, so the new
// epic sat completely untracked and git-ignored, invisible to `git status`, at real risk of being
// lost if the run's worktree were ever cleaned up. This is belt-and-suspenders: whichever skill
// SHOULD have allowlisted the epic, Minerva itself also guarantees it before ever reporting a run
// complete, since Minerva is the one vouching for the artifact's existence via getOutput. Never
// throws -- a failure here (e.g. no git repo, unexpected git error) must not block real completion
// detection; it silently skips the repair rather than risk regressing existing behavior.
//
// `entryName` is the on-disk entry: a dir name (nested) or a `NN-name.yaml` file name (flat). The
// allowlist shape differs per layout -- a directory subtree for nested, a single file for flat.
export function ensureEpicNotGitIgnored(
  workspacePath: string,
  entryName: string,
  layout: "nested" | "flat" = "nested",
  epicsRel: string = DEFAULT_EPICS_DIR,
): void {
  const relPath = join(epicsRel, entryName);
  // gitignore patterns always use "/" separators.
  const pattern = `${epicsRel.split("\\").join("/").replace(/\/+$/, "")}/${entryName}`;
  let ignored: boolean;
  try {
    execFileSync("git", ["-C", workspacePath, "check-ignore", "-q", relPath], { stdio: "pipe" });
    ignored = true; // exit 0 == ignored
  } catch (e: unknown) {
    if (typeof e === "object" && e !== null && "status" in e && (e as { status: unknown }).status === 1) {
      ignored = false; // exit 1 == the expected, non-error "not ignored" outcome
    } else {
      return; // anything else (no git repo, no .gitignore at all, etc.) -- don't risk it
    }
  }
  if (!ignored) return;

  const gitignorePath = join(workspacePath, ".gitignore");
  const allowlistHeader =
    layout === "flat" ? `!${pattern}` : `!${pattern}/`;
  const allowlistLines =
    layout === "flat" ? [allowlistHeader] : [allowlistHeader, `!${pattern}/**`];
  const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
  if (existing.includes(allowlistHeader)) return; // already allowlisted somehow -- nothing to do
  const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  writeFileSync(gitignorePath, existing + separator + allowlistLines.join("\n") + "\n");
}

// The stored completion output: the full set of the run's own epics, plus the first as a
// backward-compatible representative. Persisted opaquely on the RunRecord (`output`).
interface CompletionOutput {
  epic: CompletedEpic;
  epics: CompletedEpic[];
}

// Result of the post-planning auto-commit+push (PAN-6745). Persisted opaquely on the RunRecord
// (`plan_push`) and returned so callers/tests can assert the plan actually landed in the repo.
export interface PlanPushResult {
  committed: boolean;
  pushed: boolean;
  branch: string | null;
  reason: string;
}

// Run a git command in `cwd`, capturing exit code + streams instead of throwing. Used by the
// commit+push path so a git failure can be reported (never blocks completion detection).
function gitCapture(cwd: string, args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, stdout, stderr: "" };
  } catch (e: unknown) {
    const err = e as { status?: number; stdout?: unknown; stderr?: unknown; message?: string };
    return {
      code: typeof err?.status === "number" ? err.status : 1,
      stdout: String(err?.stdout ?? ""),
      stderr: String(err?.stderr ?? err?.message ?? ""),
    };
  }
}

function currentBranch(cwd: string): string | null {
  const r = gitCapture(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const name = r.stdout.trim();
  return r.code === 0 && name.length > 0 ? name : null;
}

// Auto-commit + push the finished plan into the run's target repo (PAN-6745 autonomy unlock).
// This is the automation of the previously-MANUAL step ("commit the plan to a real repo by hand")
// that was the single thing standing between a produced plan and a build agent being able to check
// it out. Called exactly once per run, from checkAndMarkComplete, at the moment the run is marked
// complete.
//
// Behavior + guardrails:
//   - ONLY when git side effects are on (git-side-effects.ts, MINERVA_GIT_SIDE_EFFECTS). When they
//     are off -- the default under Pantheon -- nothing is staged, committed or pushed: the runtime
//     that runs Minerva commits and pushes the files listed in the run's `plan_artifacts`.
//   - ONLY for worktree workspaces. A fresh_init scratch workspace is a throwaway local git-init
//     with no `origin` remote -- there is nothing to push to, so this no-ops cleanly. (Post-PAN-6745
//     resolution, greenfield seeds resolve to a real incubator repo and take the worktree path, so
//     they DO get pushed; only fully-unconfigured deployments still hit fresh_init.)
//   - Stages each completed epic's on-disk entry (a dir subtree for nested, a single file for flat)
//     plus any .gitignore repair ensureEpicNotGitIgnored just wrote.
//   - Idempotent: if nothing is staged (e.g. plugin-hive's own /plan already committed the plan, or
//     this ran before), it no-ops without an empty commit.
//   - Commits with a fixed inline identity so it never depends on the run host's global git config.
//   - Pushes the run-scoped branch (run/<run_id>, the branch the worktree path already cut off
//     the run's base branch, `dev` by default) to `origin`. NEVER force-pushes.
//   - Never throws: any git failure is captured and reported in the result, so a push problem can
//     never wedge completion detection or the run's terminal transition.
export function commitAndPushPlan(
  record: Pick<RunRecord, "run_id" | "workspace_path" | "workspace_kind" | "tool" | "tool_id" | "base_branch">,
  epics: CompletedEpic[],
): PlanPushResult {
  const epicsRel = toolForRecord(record).completion_detector.epics_dir;
  const baseBranch = baseBranchForRecord(record);
  if (!gitSideEffectsEnabled()) {
    return {
      committed: false,
      pushed: false,
      branch: currentBranch(record.workspace_path),
      reason: `git side effects are off (${gitSideEffectsOffReason()}) -- plan left uncommitted for the runtime to commit and push`,
    };
  }
  if (record.workspace_kind !== "worktree") {
    return { committed: false, pushed: false, branch: null, reason: "fresh_init workspace has no remote to push to -- skipped" };
  }
  const cwd = record.workspace_path;

  for (const epic of epics) {
    gitCapture(cwd, ["add", "--", join(epicsRel, epic.entry_name)]);
  }
  gitCapture(cwd, ["add", "--", ".gitignore"]); // best-effort; harmless if unchanged/absent

  // `git diff --cached --quiet` exits 0 when nothing is staged -> idempotent no-op (no empty commit).
  if (gitCapture(cwd, ["diff", "--cached", "--quiet"]).code === 0) {
    return { committed: false, pushed: false, branch: currentBranch(cwd), reason: "nothing to commit -- plan already committed" };
  }

  const msg = `plan(${record.run_id}): commit planned work so build agents can execute`;
  const committed = gitCapture(cwd, [
    "-c", `user.email=${process.env.MINERVA_GIT_EMAIL || "minerva@users.noreply.github.com"}`,
    "-c", `user.name=${process.env.MINERVA_GIT_NAME || "minerva"}`,
    "commit", "-q", "-m", msg,
  ]);
  if (committed.code !== 0) {
    return { committed: false, pushed: false, branch: currentBranch(cwd), reason: `commit failed: ${committed.stderr.trim()}` };
  }

  const branch = currentBranch(cwd);
  if (!branch) {
    return { committed: true, pushed: false, branch: null, reason: "committed, but could not resolve a branch to push" };
  }
  // Explicit refspec (HEAD:refs/heads/<branch>), plain push -- no --force, ever.
  const pushed = gitCapture(cwd, ["push", "origin", `HEAD:refs/heads/${branch}`]);
  if (pushed.code !== 0) {
    return { committed: true, pushed: false, branch, reason: `committed, push failed: ${pushed.stderr.trim()}` };
  }
  // Gate-2: also land the plan bundle on the target repo's base branch (`dev` by default -- see
  // tool-descriptor.ts resolveBaseBranch), which is where the build lane checks out to find a
  // committed plan. The run branch was cut from that base, so HEAD is base + this one plan commit
  // and fast-forwards cleanly. Best-effort + NEVER force: if the base moved on origin since the
  // worktree was cut this is skipped and reported, and the plan is still durably pushed on the run
  // branch above.
  const devPush =
    branch === baseBranch
      ? { code: 0, stdout: "", stderr: "" }
      : gitCapture(cwd, ["push", "origin", `HEAD:refs/heads/${baseBranch}`]);
  const devNote =
    devPush.code === 0
      ? `; plan landed on ${baseBranch} for the build lane`
      : `; ${baseBranch} fast-forward skipped: ${devPush.stderr.trim()}`;
  return { committed: true, pushed: true, branch, reason: `plan committed + pushed to origin/${branch}${devNote}` };
}


// What a finished run wrote, for whoever commits it (PANT-2084). Paths are relative to
// `workspace_path`; `branch` is the branch those files sit on. Persisted on the RunRecord
// (`plan_artifacts`) and returned by getOutput and bin/minerva-plan.
export interface PlanArtifacts {
  workspace_path: string;
  branch: string | null;
  paths: string[];
  committed: boolean;
  pushed: boolean;
  git_side_effects: GitSideEffects;
}

function filesUnder(root: string, abs: string): string[] {
  let st: import("node:fs").Stats;
  try {
    st = statSync(abs);
  } catch {
    return [];
  }
  if (st.isFile()) return [relative(root, abs)];
  if (!st.isDirectory()) return [];
  return readdirSync(abs)
    .sort()
    .flatMap((name) => filesUnder(root, join(abs, name)));
}

// Lists the plan files of `epics` in the run workspace, plus .gitignore when the workspace's copy
// differs from HEAD (ensureEpicNotGitIgnored may have just allowlisted an epic there). Reads only:
// local `git` queries, no network, no writes.
export function describePlanArtifacts(
  record: Pick<RunRecord, "workspace_path" | "tool" | "tool_id">,
  epics: CompletedEpic[],
  planPush: Pick<PlanPushResult, "committed" | "pushed">,
): PlanArtifacts {
  const root = record.workspace_path;
  const epicsRel = toolForRecord(record).completion_detector.epics_dir;
  const paths = epics.flatMap((epic) => filesUnder(root, join(root, epicsRel, epic.entry_name)));
  const gitignore = gitCapture(root, ["status", "--porcelain", "--", ".gitignore"]);
  if (gitignore.code === 0 && gitignore.stdout.trim().length > 0) paths.push(".gitignore");
  return {
    workspace_path: root,
    branch: currentBranch(root),
    paths,
    committed: planPush.committed,
    pushed: planPush.pushed,
    git_side_effects: gitSideEffects(),
  };
}

// Called by kickoff-engine.ts after every drive/resume call, before appending a new pending
// question. Returns true (and marks the run complete) if plugin-hive's own skill has written epic
// artifact(s) into the workspace since the run started. Files ALL of the run's own epics into the
// completion output (multi-epic plans are the norm, not the exception).
export function checkAndMarkComplete(runId: string): boolean {
  const record = readRunRecord(runId);
  // Already terminal (complete, or aborted by a concurrent abortRun): nothing left to record.
  if (isTerminalStatus(record.status)) return true;
  const baselineIds = new Set(record.baseline_epic_ids ?? []);
  const detector = toolForRecord(record).completion_detector;
  const epics = findCompletedEpics(record.workspace_path, baselineIds, detector);
  if (epics.length === 0) return false;
  for (const epic of epics) {
    ensureEpicNotGitIgnored(record.workspace_path, epic.entry_name, epic.layout, detector.epics_dir);
  }
  // Commit + push the plan into the target repo when git side effects are on (PAN-6745); when
  // they are off this only reports that it skipped. Never throws -- a git failure is captured on the result and must not block the
  // run's transition to complete.
  // Listed before the commit cleans the tree, so a .gitignore repair shows up either way.
  const written = describePlanArtifacts(record, epics, { committed: false, pushed: false });
  let planPush: PlanPushResult;
  try {
    planPush = commitAndPushPlan(record, epics);
  } catch (e) {
    planPush = { committed: false, pushed: false, branch: null, reason: `commit/push errored: ${e instanceof Error ? e.message : String(e)}` };
  }
  const planArtifacts: PlanArtifacts = { ...written, committed: planPush.committed, pushed: planPush.pushed };
  const output: CompletionOutput = { epic: epics[0]!, epics }; // length checked non-empty above
  // The transition is decided under the run lock: if an abort landed while we were committing,
  // the run stays aborted and this is not a second terminal transition.
  const { changed } = mutateRunRecord(runId, (current) =>
    isTerminalStatus(current.status) ? null : { status: "complete", output, plan_push: planPush, plan_artifacts: planArtifacts },
  );
  if (!changed) return true;
  finalizeRunMetrics(runId);

  // AD-4: exactly one ledger record + one cleanup_needed event per run, at the moment it
  // transitions to a terminal state. Only the process whose locked write made the transition
  // reaches this line, so this call is not repeated on re-checks.
  recordCleanup(runId, "complete");
  return true;
}

// Normalize whatever shape is persisted in record.output into { epic, epics }. Handles the current
// CompletionOutput shape as well as two legacy shapes for forward/backward safety: a bare
// CompletedEpic (older single-epic records) and a { epic } wrapper without `epics`.
function normalizeOutput(raw: unknown): { epic: CompletedEpic | null; epics: CompletedEpic[] } {
  if (!raw || typeof raw !== "object") return { epic: null, epics: [] };
  const o = raw as Record<string, unknown>;
  if (Array.isArray(o.epics)) {
    const epics = o.epics as CompletedEpic[];
    const first = (o.epic as CompletedEpic | undefined) ?? epics[0];
    return { epic: first ?? null, epics };
  }
  if (o.epic && typeof o.epic === "object") {
    return { epic: o.epic as CompletedEpic, epics: [o.epic as CompletedEpic] };
  }
  if (typeof o.epic_id === "string") {
    return { epic: raw as CompletedEpic, epics: [raw as CompletedEpic] }; // legacy bare CompletedEpic
  }
  return { epic: null, epics: [] };
}

export function getOutput(params: Record<string, unknown>): Record<string, unknown> {
  const runId = params.run_id;
  if (typeof runId !== "string") {
    throw new MinervaError("VALIDATION_FAILED", "getOutput requires a string run_id");
  }
  const record = readRunRecord(runId);
  if (record.status !== "complete" || !record.output) {
    throw new MinervaError("NOT_READY", `Run ${runId} has not reached completion yet (status: ${record.status})`);
  }
  const { epic, epics } = normalizeOutput(record.output);
  return {
    epic,
    epics,
    metrics: record.metrics ?? null,
    plan_artifacts: record.plan_artifacts ?? null,
    plan_push: record.plan_push ?? null,
  };
}
