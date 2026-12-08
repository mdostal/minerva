// Park (PANT-1930, part 1 of PANT-696): turn a run that is waiting on a human into a portable
// bundle that any instance, on any host, can later resume from -- without a live session.
//
// The bundle is a plain directory (files only, no Pantheon needed):
//
//   manifest.yaml     what this is, which run, when, which files
//   run.yaml          the run record with host paths made relative (see RELATIVE PATHS below)
//   questions.yaml    the pending questions (what the run is waiting on) plus every question
//   transcript.jsonl  the append-only log of every driver turn (prompt + raw result + session)
//   plan-state/       a copy of the tool's state dir (.pHive for plugin-hive) at park time
//   workspace.yaml    repo, base_branch, branch, HEAD sha -- the pushed commit to re-check-out
//   RESUME.md         how to pick this up, for a human, an agent, or another driver
//
// RELATIVE PATHS: in the bundle's run.yaml, workspace_path is "workspace" (relative to the run dir
// a resumer restores into) and state_path is relative to workspace_path (e.g. ".pHive").
// target_repo, a host-local checkout path, becomes the repo's slug or remote URL.
//
// The workspace branch is pushed (unless push: false), after committing any uncommitted work as a
// park snapshot, so the bundle's HEAD sha exists on the remote. Anything that would leave work
// behind on this host fails loudly: a detached HEAD, no origin remote, a rejected push, or a
// remote branch that does not end up at HEAD.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, relative, resolve, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { stringify as yamlStringify } from "yaml";
import { MinervaError } from "./errors.ts";
import {
  minervaHome,
  mutateRunRecord,
  readRunRecord,
  readAllRunRecords,
  parseTranscript,
  runDir,
  transcriptPath,
  type RunRecord,
} from "./run-manager.ts";
import { currentPark, readStagedAnswers, serializeQuestions } from "./staged-input.ts";
import { normalizeTargetRepoValue } from "./target-repo-signal.ts";
import { GIT_SIDE_EFFECTS_VAR, gitSideEffectsEnabled, gitSideEffectsOffReason } from "./git-side-effects.ts";

export const PARK_BUNDLE_FORMAT = "minerva-park-bundle";
export const PARK_BUNDLE_VERSION = 1;

export const BUNDLE_FILES = [
  "manifest.yaml",
  "run.yaml",
  "questions.yaml",
  "transcript.jsonl",
  "plan-state/",
  "workspace.yaml",
  "RESUME.md",
] as const;

export interface WorkspacePointer {
  // Where to clone from: the workspace's origin remote URL as recorded on the parking host.
  repo: string;
  // owner/repo when the remote is a GitHub URL, else null.
  repo_slug: string | null;
  base_branch: string;
  branch: string;
  head_sha: string;
  pushed: boolean;
  // Only meaningful with pushed: false -- whether uncommitted work was left in the workspace.
  dirty: boolean;
}

export interface ParkResult {
  run_id: string;
  bundle_path: string;
  workspace: WorkspacePointer;
  pending_questions: number;
  transcript_turns: number;
}

export function defaultParkDir(runId: string): string {
  return join(minervaHome(), "parked", runId);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gitError(e: unknown): string {
  if (e && typeof e === "object" && "stderr" in e) {
    const stderr = String((e as { stderr: unknown }).stderr ?? "").trim();
    if (stderr) return stderr;
  }
  return e instanceof Error ? e.message : String(e);
}

function unpushable(runId: string, why: string): MinervaError {
  return new MinervaError("VALIDATION_FAILED", `Cannot park run ${runId}: ${why}`);
}

// Commit any uncommitted work (park snapshot), push the branch, and verify the remote branch is at
// HEAD. With push: false nothing is changed; the pointer just records what is there.
export function preparePushedWorkspace(record: RunRecord, push: boolean): WorkspacePointer {
  const runId = record.run_id;
  const ws = record.workspace_path;
  if (!existsSync(ws)) throw unpushable(runId, `workspace ${ws} does not exist`);

  let branch: string;
  try {
    branch = git(ws, ["rev-parse", "--abbrev-ref", "HEAD"]);
  } catch (e) {
    throw unpushable(runId, `workspace is not a git checkout with a commit: ${gitError(e)}`);
  }
  if (branch === "HEAD") throw unpushable(runId, "workspace is on a detached HEAD; there is no branch to push");

  let repo = "";
  try {
    repo = git(ws, ["remote", "get-url", "origin"]);
  } catch {
    if (push) throw unpushable(runId, "workspace has no origin remote, so its branch cannot be pushed");
  }

  const dirty = git(ws, ["status", "--porcelain"]).length > 0;
  if (push && dirty) {
    try {
      git(ws, ["add", "-A"]);
      git(ws, ["commit", "-q", "-m", `minerva park: run ${runId} (snapshot of uncommitted work at park time)`]);
    } catch (e) {
      throw unpushable(runId, `could not commit uncommitted workspace changes: ${gitError(e)}`);
    }
  }

  const headSha = git(ws, ["rev-parse", "HEAD"]);
  if (push) {
    try {
      git(ws, ["push", "-q", "-u", "origin", `${branch}:refs/heads/${branch}`]);
    } catch (e) {
      throw unpushable(runId, `push of ${branch} to origin failed: ${gitError(e)}`);
    }
    let remoteSha = "";
    try {
      remoteSha = git(ws, ["ls-remote", "origin", `refs/heads/${branch}`]).split(/\s+/)[0] ?? "";
    } catch (e) {
      throw unpushable(runId, `could not verify the pushed branch: ${gitError(e)}`);
    }
    if (remoteSha !== headSha) {
      throw unpushable(runId, `origin/${branch} is at ${remoteSha || "nothing"} after push, not HEAD ${headSha}`);
    }
  }

  return {
    repo,
    repo_slug: repo ? normalizeTargetRepoValue(repo).slug : null,
    base_branch: record.base_branch ?? "dev",
    branch,
    head_sha: headSha,
    pushed: push,
    dirty: push ? false : dirty,
  };
}

// The record a resumer restores, with every host-specific path replaced (see RELATIVE PATHS).
export function portableRunRecord(record: RunRecord, pointer: WorkspacePointer): RunRecord {
  const stateRel = relative(record.workspace_path, record.state_path) || ".";
  const { park: _park, claimed_by: _owner, claimed_at: _claimedAt, ...rest } = record;
  const portable: RunRecord = {
    ...rest,
    workspace_path: "workspace",
    state_path: stateRel.startsWith("..") || isAbsolute(stateRel) ? ".pHive" : stateRel,
  };
  if (record.target_repo !== undefined) {
    const repo = pointer.repo_slug ?? (pointer.repo || undefined);
    if (repo) portable.target_repo = repo;
    else delete portable.target_repo;
  }
  return portable;
}

function resumeMarkdown(record: RunRecord, pointer: WorkspacePointer, turns: number): string {
  const pending = record.questions.filter((q) => q.status === "pending");
  const questionLines = pending.length
    ? pending.map((q) => `- \`${q.id}\` (${q.channel}${q.kind ? `, ${q.kind}` : ""}): ${q.text.replace(/\s+/g, " ").trim()}` +
        (q.options && q.options.length ? `\n  options: ${q.options.join(" | ")}` : "")).join("\n")
    : "- (none recorded)";
  const clone = pointer.repo || "<the repo this run was planned in>";
  return `# Resume parked Minerva run ${record.run_id}

This run stopped because it needs answers. Nothing is running; everything needed to continue is in
this directory and on the branch below.

## Idea

${(record.idea ?? "(not recorded)").trim()}

## Waiting on

${questionLines}

## Workspace

- repo: ${clone}
- branch: \`${pointer.branch}\` at \`${pointer.head_sha}\`${pointer.pushed ? " (pushed)" : " (NOT pushed: the commit exists only on the parking host)"}
- base branch: \`${pointer.base_branch}\`

Re-create it anywhere with:

\`\`\`sh
git clone ${clone} workspace
git -C workspace checkout -B ${pointer.branch} ${pointer.head_sha}
\`\`\`

## How to continue

- **With Minerva:** resume from this bundle (\`resumeRun\`, PANT-1931). It restores the workspace
  above, tries the original session (\`session_id\` in run.yaml), and falls back to replaying
  \`transcript.jsonl\` when that session is gone.
- **With another driver or by hand:** read the idea above, \`plan-state/\` (the planning tool's state
  at park time), and \`transcript.jsonl\` (${turns} turn(s): every prompt sent and the raw result
  returned, in order). Answer the questions in \`questions.yaml\`, then carry on from the last turn.

## Files

${BUNDLE_FILES.map((f) => `- \`${f}\``).join("\n")}
`;
}

export function parkRun(params: Record<string, unknown>): ParkResult {
  const runId = params.run_id;
  if (typeof runId !== "string" || runId.length === 0) {
    throw new MinervaError("VALIDATION_FAILED", "parkRun requires a string run_id");
  }
  if (params.out !== undefined && (typeof params.out !== "string" || params.out.length === 0)) {
    throw new MinervaError("VALIDATION_FAILED", "parkRun `out` must be a non-empty string path");
  }
  if (params.push !== undefined && typeof params.push !== "boolean") {
    throw new MinervaError("VALIDATION_FAILED", "parkRun `push` must be a boolean");
  }
  // Pushing the workspace branch is a git side effect (git-side-effects.ts): on by default only
  // when they are on. With them off the bundle is written unpushed (resumable on this host), and
  // an explicit `push: true` is refused rather than silently ignored.
  if (params.push === true && !gitSideEffectsEnabled()) {
    throw new MinervaError(
      "VALIDATION_FAILED",
      `parkRun push:true is not allowed while git side effects are off (${gitSideEffectsOffReason()}). ` +
        `The runtime pushes the workspace branch; set ${GIT_SIDE_EFFECTS_VAR}=on to let Minerva push.`,
    );
  }
  const push = params.push ?? gitSideEffectsEnabled();

  const snapshot = readRunRecord(runId);
  assertParkable(snapshot);
  const transcript = readParkTranscript(runId);
  // Git can take longer than the run lock's stale interval. Take the lock only for publication.
  const pointer = preparePushedWorkspace(snapshot, push);
  let result!: ParkResult;
  mutateRunRecord(runId, (record) => {
    assertParkable(record);
    if (record.workspace_path !== snapshot.workspace_path || readParkTranscript(runId) !== transcript) {
      throw new MinervaError("NOT_READY", `Run ${runId} advanced while parking. Retry parkRun.`);
    }
    const parked_at = new Date().toISOString();
    result = writeParkBundle({ ...record, park: currentPark(record) }, params.out, pointer, transcript, parked_at);
    return { park: {
      bundle_path: result.bundle_path,
      parked_at,
      branch: pointer.branch,
      head_sha: pointer.head_sha,
      pushed: pointer.pushed,
    } };
  });
  return result;
}

function readParkTranscript(runId: string): string {
  const path = transcriptPath(runId);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function assertParkable(record: RunRecord): void {
  const runId = record.run_id;
  if (record.claimed_by) throw new MinervaError("NOT_READY", `Run ${runId} is being resumed`);
  if (record.status !== "waiting_on_human") {
    throw new MinervaError(
      "VALIDATION_FAILED",
      `Cannot park run ${runId}: status is "${record.status}", and only a run waiting_on_human can be parked`,
    );
  }
}

function writeParkBundle(
  record: RunRecord, output: unknown, pointer: WorkspacePointer, transcriptText: string, parkedAt: string,
): ParkResult {
  const runId = record.run_id;
  const out = resolve(typeof output === "string" ? output : defaultParkDir(runId));
  const runRoot = resolve(runDir(runId));
  if (out === runRoot || out.startsWith(runRoot + "/") || runRoot.startsWith(out + "/")) {
    throw new MinervaError("VALIDATION_FAILED", `parkRun \`out\` must not overlap the run directory ${runRoot}`);
  }

  const { entries } = parseTranscript(transcriptText);
  const pending = record.questions.filter((q) => q.status === "pending");

  // Build in a sibling temp dir and rename into place, so `out` is only ever absent, the previous
  // bundle, or a complete new bundle.
  mkdirSync(dirname(out), { recursive: true });
  const tmp = `${out}.tmp-${process.pid}-${randomUUID()}`;
  mkdirSync(tmp, { recursive: true });
  try {
    writeFileSync(
      join(tmp, "manifest.yaml"),
      yamlStringify({
        format: PARK_BUNDLE_FORMAT,
        version: PARK_BUNDLE_VERSION,
        run_id: runId,
        parked_at: parkedAt,
        parked_on: hostname(),
        status: record.status,
        session_id: record.session_id,
        pending_questions: pending.length,
        transcript_turns: entries.length,
        tool_id: record.tool_id ?? null,
        plan_runtime: record.plan_runtime ?? null,
        plan_model: record.plan_model ?? null,
        paths: {
          workspace_path: "relative to the run directory the bundle is restored into",
          state_path: "relative to workspace_path",
        },
        files: [...BUNDLE_FILES],
      }),
    );
    writeFileSync(join(tmp, "run.yaml"), JSON.stringify(portableRunRecord(record, pointer), null, 2));
    writeFileSync(
      join(tmp, "questions.yaml"),
      serializeQuestions(record, readStagedAnswers(record)),
    );
    writeFileSync(join(tmp, "transcript.jsonl"), transcriptText);
    const planState = join(tmp, "plan-state");
    const source = record.park ? join(record.park.bundle_path, "plan-state") : record.state_path;
    if (existsSync(source)) cpSync(source, planState, { recursive: true });
    else mkdirSync(planState);
    writeFileSync(join(tmp, "workspace.yaml"), yamlStringify(pointer));
    writeFileSync(join(tmp, "RESUME.md"), resumeMarkdown(record, pointer, entries.length));

    if (existsSync(out)) rmSync(out, { recursive: true, force: true });
    renameSync(tmp, out);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }

  return {
    run_id: runId,
    bundle_path: out,
    workspace: pointer,
    pending_questions: pending.length,
    transcript_turns: entries.length,
  };
}

export function listPending(params: Record<string, unknown>): Record<string, unknown> {
  if (params.all !== undefined && typeof params.all !== "boolean") {
    throw new MinervaError("VALIDATION_FAILED", "listPending all must be a boolean");
  }
  const { records, skipped } = readAllRunRecords();
  const runs = records
    .filter((record) => params.all === true || record.status === "waiting_on_human")
    .map((record) => {
      const park = record.status === "waiting_on_human" ? currentPark(record) : undefined;
      return {
        run_id: record.run_id,
        status: record.status,
        created_at: record.created_at,
        bundle_path: park?.bundle_path ?? null,
        parked_at: park?.parked_at ?? null,
        questions: record.questions.filter((question) => question.status === "pending"),
      };
    });
  return { runs, skipped };
}
