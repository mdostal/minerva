import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import { MinervaError } from "./errors.ts";
import { defaultParkDir, PARK_BUNDLE_FORMAT, PARK_BUNDLE_VERSION, type WorkspacePointer } from "./park.ts";
import { validateBranch } from "./tool-descriptor.ts";
import { isUuidShaped, minervaHome, readRunRecord, type RunRecord } from "./run-manager.ts";
import { GIT_SIDE_EFFECTS_VAR, gitSideEffectsEnabled, gitSideEffectsOffReason } from "./git-side-effects.ts";

// Resuming a parked bundle clones the workspace repo and takes a lease by pushing a tag to it.
// Both are git network side effects (git-side-effects.ts), so with them off the resume is refused
// up front instead of half-running. A run parked with them off was not pushed either, so its
// bundle only resumes in place on the host that parked it (answer it there instead).
function requireGitSideEffects(what: string): void {
  if (gitSideEffectsEnabled()) return;
  throw new MinervaError(
    "VALIDATION_FAILED",
    `${what} needs git network access, and git side effects are off (${gitSideEffectsOffReason()}). ` +
      `Set ${GIT_SIDE_EFFECTS_VAR}=on to resume a pushed park bundle.`,
  );
}

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 120_000,
    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file:https:http:ssh:git", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

function statIfPresent(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function invalid(message: string): never {
  throw new MinervaError("VALIDATION_FAILED", message);
}

export function readResumeBundle(params: Record<string, unknown>) {
  const { bundle, run_id: runId, force } = params;
  if ((bundle === undefined) === (runId === undefined)) invalid("resumeRun requires exactly one of bundle or run_id");
  if (force !== undefined && typeof force !== "boolean") invalid("resumeRun force must be a boolean");
  let path: string;
  if (typeof bundle === "string" && bundle.trim()) {
    path = resolve(bundle);
  } else if (bundle === undefined && isUuidShaped(runId)) {
    const fallback = defaultParkDir(runId as string);
    try {
      path = readRunRecord(runId as string).park?.bundle_path ?? fallback;
    } catch (error) {
      if (!(error instanceof MinervaError) || error.code !== "NOT_FOUND") throw error;
      path = fallback;
    }
  } else {
    return invalid("resumeRun requires a bundle path or UUID run_id");
  }

  const manifest = parse(readFileSync(join(path, "manifest.yaml"), "utf8"));
  const record = parse(readFileSync(join(path, "run.yaml"), "utf8")) as RunRecord;
  const pointer = parse(readFileSync(join(path, "workspace.yaml"), "utf8")) as WorkspacePointer;
  if (manifest?.format !== PARK_BUNDLE_FORMAT || manifest?.version !== PARK_BUNDLE_VERSION ||
      !isUuidShaped(record?.run_id) || manifest.run_id !== record.run_id ||
      (runId !== undefined && runId !== record.run_id) ||
      typeof manifest.parked_at !== "string" || record.status !== "waiting_on_human" ||
      !Array.isArray(record.questions) || !Array.isArray(record.baseline_epic_ids)) {
    invalid("Invalid or unsupported Minerva park bundle");
  }
  if (typeof pointer?.repo !== "string" || !pointer.repo || typeof pointer.branch !== "string" ||
      typeof pointer.base_branch !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pointer.head_sha) ||
      pointer.dirty) {
    invalid("Park bundle needs a remote, branch and committed workspace SHA");
  }
  if (record.workspace_path !== "workspace" || typeof record.state_path !== "string" ||
      !record.state_path || isAbsolute(record.state_path) || record.state_path.split(/[\\/]/).includes("..")) {
    invalid("Invalid workspace or state path in park bundle");
  }
  validateBranch(pointer.branch, "workspace.branch");
  validateBranch(pointer.base_branch, "workspace.base_branch");
  return {
    path, pointer, record, parkedAt: manifest.parked_at as string, force: force === true,
    transcript: readFileSync(join(path, "transcript.jsonl"), "utf8"),
  };
}

type ResumeBundle = ReturnType<typeof readResumeBundle>;

export function restoreWorkspace(bundle: ResumeBundle, { deferPlanState = false } = {}) {
  requireGitSideEffects("Restoring a parked workspace (git clone)");
  const root = resolve(minervaHome(), "resume-workspaces");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(root, bundle.record.run_id + "-"));
  const repo = join(tmp, "repo.git");
  const workspace = join(tmp, "workspace");
  const { pointer } = bundle;
  const state = resolve(workspace, bundle.record.state_path);
  try {
    git(tmp, ["clone", "--bare", "--no-local", "--no-tags", "--", pointer.repo, repo]);
    // Create a private branch at the parked SHA even if the remote branch has since advanced.
    git(repo, ["worktree", "add", "-B", pointer.branch, workspace, pointer.head_sha]);
    const stateRel = relative(workspace, state);
    let ancestor = workspace;
    for (const part of stateRel.split(sep).filter(Boolean)) {
      if (part.toLowerCase() === ".git") invalid("Plan-state path enters Git metadata");
      ancestor = join(ancestor, part);
      if (statIfPresent(ancestor)?.isDirectory() === false) invalid("Plan-state path must use real directories");
    }
    const copyPlanState = () => cpSync(join(bundle.path, "plan-state"), state, {
      recursive: true,
      filter(source, destination) {
        if (source !== join(bundle.path, "plan-state") && relative(state, destination).split(sep).some((part) => part.toLowerCase() === ".git")) {
          invalid("Plan-state snapshot contains Git metadata");
        }
        if (lstatSync(source).isSymbolicLink()) invalid("Plan-state snapshot contains a symbolic link");
        if (statIfPresent(destination)?.isSymbolicLink()) invalid("Plan-state destination contains a symbolic link");
        return true;
      },
    });
    if (!deferPlanState) copyPlanState();
    return { repo, workspace, state, copyPlanState, discard: () => rmSync(tmp, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
}

// A lease lives on the shared remote. A per-home lock cannot coordinate copies of a bundle.
// Each lease has a unique tag object, so a previous holder cannot release a replacement lease.
export function claimResume(repo: string, bundle: ResumeBundle) {
  requireGitSideEffects("Claiming a parked run (lease tag push)");
  const tag = "minerva-resume/" + bundle.record.run_id;
  const ref = "refs/tags/" + tag;
  const current = git(repo, ["ls-remote", "--refs", "origin", ref]).split(/\s+/)[0] ?? "";
  if (current && !bundle.force) {
    throw new MinervaError("NOT_READY", `Run ${bundle.record.run_id} is claimed. Use force only to recover an abandoned lease.`);
  }
  const claim = { claimed_by: `${hostname()}:${process.pid}:${randomUUID()}`, claimed_at: new Date().toISOString() };
  const identity = git(repo, ["var", "GIT_COMMITTER_IDENT"]);
  const token = git(repo, ["mktag"], [
    `object ${bundle.pointer.head_sha}`, "type commit", `tag ${tag}`, `tagger ${identity}`, "",
    JSON.stringify(claim), "",
  ].join("\n"));
  git(repo, ["push", `--force-with-lease=${ref}:${current}`, "origin", `${token}:${ref}`]);
  return {
    claim,
    release() {
      git(repo, ["push", `--force-with-lease=${ref}:${token}`, "origin", `:${ref}`]);
    },
  };
}
