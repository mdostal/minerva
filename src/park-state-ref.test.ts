// park-state-ref.test.ts — PANT-1249 / PANT-1257 (a): a run that parks on a pushing path pushes
// its branch run/<id> at park time and its park record carries state_ref.kind "git" with a sha
// that resolves on the remote from a fresh clone; a run on a non-pushing path carries a
// device-local state_ref.kind "file". Scripted fake Driver over a real worktree whose seed repo
// has a bare `origin` (the park.test.ts harness).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startRun, submitAnswers, parkOnCause, getQuestions, __setDriverForTest } from "./kickoff-engine.ts";
import { getRunStatus, readRunRecord } from "./run-manager.ts";
import { createSeedRepo } from "./test-cli.ts";
import type { Driver, DriverInput, DriverResult } from "./driver.ts";
import { GIT_SIDE_EFFECTS_VAR } from "./git-side-effects.ts";

let minervaHome: string;
let seedRepo: string;
let originRepo: string;
let cloneRoot: string;
let savedDriver: Driver | undefined;
let previousSeedRepo: string | undefined;
let previousHome: string | undefined;
let previousParkPush: string | undefined;
let previousGitSideEffects: string | undefined;

// Every turn writes a file into the workspace (uncommitted planning progress) and asks a question.
class WritingDriver implements Driver {
  turns = 0;
  async runTurn(input: DriverInput): Promise<DriverResult> {
    this.turns++;
    writeFileSync(join(input.cwd, `progress-${this.turns}.md`), `turn ${this.turns}\n`);
    return {
      session_id: "sess-state-ref",
      raw_result: JSON.stringify({
        question: `What is the product strategy (turn ${this.turns})?`,
        suggested_channel: "human",
        confidence: 0.2,
        reason: "strategic, ambiguous",
        kind: "free-text",
        options: null,
        qid: `strategy-${this.turns}`,
      }),
    };
  }
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

before(() => {
  previousHome = process.env.MINERVA_HOME;
  previousParkPush = process.env.MINERVA_PARK_PUSH;
  delete process.env.MINERVA_PARK_PUSH;
  // The pushing-path tests need git side effects on (PANT-2084); pin it so a core-api URL in the
  // environment (Pantheon mode) cannot turn them off underneath.
  previousGitSideEffects = process.env[GIT_SIDE_EFFECTS_VAR];
  process.env[GIT_SIDE_EFFECTS_VAR] = "on";
  minervaHome = mkdtempSync(join(tmpdir(), "minerva-home-state-ref-"));
  process.env.MINERVA_HOME = minervaHome;
  seedRepo = createSeedRepo();
  originRepo = mkdtempSync(join(tmpdir(), "minerva-state-ref-origin-"));
  execFileSync("git", ["init", "-q", "--bare", originRepo]);
  git(seedRepo, "remote", "add", "origin", originRepo);
  git(seedRepo, "push", "-q", "origin", "dev");
  previousSeedRepo = process.env.MINERVA_SEED_REPO;
  process.env.MINERVA_SEED_REPO = seedRepo;
  cloneRoot = mkdtempSync(join(tmpdir(), "minerva-state-ref-clone-"));
  savedDriver = __setDriverForTest(new WritingDriver());
});

after(() => {
  if (savedDriver) __setDriverForTest(savedDriver);
  for (const d of [minervaHome, seedRepo, originRepo, cloneRoot]) rmSync(d, { recursive: true, force: true });
  if (previousSeedRepo === undefined) delete process.env.MINERVA_SEED_REPO;
  else process.env.MINERVA_SEED_REPO = previousSeedRepo;
  if (previousHome === undefined) delete process.env.MINERVA_HOME;
  else process.env.MINERVA_HOME = previousHome;
  if (previousParkPush === undefined) delete process.env.MINERVA_PARK_PUSH;
  else process.env.MINERVA_PARK_PUSH = previousParkPush;
  if (previousGitSideEffects === undefined) delete process.env[GIT_SIDE_EFFECTS_VAR];
  else process.env[GIT_SIDE_EFFECTS_VAR] = previousGitSideEffects;
});

async function parkedRun(): Promise<string> {
  const { run_id } = (await startRun({ idea: "a tiny CLI todo app", defaults: { mode: "off" } })) as { run_id: string };
  assert.equal(readRunRecord(run_id).status, "waiting_on_human");
  return run_id;
}

function stateRefOf(runId: string): Record<string, any> {
  const { park } = getRunStatus({ run_id: runId }) as { park: Record<string, any> };
  return park.state_ref;
}

// Clone origin into a brand-new directory and check the sha is there, on the named branch.
function assertResolvesFromFreshClone(ref: Record<string, any>, file: string): void {
  const clone = mkdtempSync(join(cloneRoot, "c-"));
  execFileSync("git", ["clone", "-q", ref.repo, clone], { stdio: "ignore" });
  assert.equal(git(clone, "rev-parse", `origin/${ref.branch}`), ref.sha, "the branch on the remote is at the park's sha");
  assert.equal(git(clone, "cat-file", "-t", ref.sha), "commit");
  assert.ok(git(clone, "ls-tree", "-r", "--name-only", ref.sha).split("\n").includes(file), `${file} is in the parked commit`);
}

test("a run that parks on a pushing path pushes run/<id> and its park record carries a git state_ref that resolves from a fresh clone", async () => {
  const runId = await parkedRun();
  const ref = stateRefOf(runId);

  assert.equal(ref.kind, "git");
  assert.equal(ref.branch, `run/${runId}`);
  assert.equal(ref.repo, originRepo);
  assert.match(ref.sha, /^[0-9a-f]{40}$/);
  assert.equal(git(originRepo, "rev-parse", `refs/heads/run/${runId}`), ref.sha, "pushed at park time");
  assertResolvesFromFreshClone(ref, "progress-1.md");

  // Every park pushes again: the next park's sha carries the next turn's work.
  const { questions } = getQuestions({ run_id: runId, channel: "human" }) as { questions: { id: string }[] };
  await submitAnswers({ run_id: runId, channel: "human", answers: [{ question_id: questions[0]!.id, answer: "go" }] });
  const next = stateRefOf(runId);
  assert.equal(next.kind, "git");
  assert.notEqual(next.sha, ref.sha);
  assertResolvesFromFreshClone(next, "progress-2.md");
});

test("a time park (parkOnCause) on a pushing path also pushes and records a git state_ref", async () => {
  const runId = await parkedRun();
  writeFileSync(join(readRunRecord(runId).workspace_path, "waiting.md"), "waiting on time\n");
  const park = parkOnCause(runId, { kind: "awaiting-time", not_before: "2026-10-31T18:00:00.000Z", renewals: 0 });
  assert.equal(park.state_ref?.kind, "git");
  const ref = stateRefOf(runId);
  assert.equal(ref.kind, "git");
  assertResolvesFromFreshClone(ref, "waiting.md");
});

test("a run that parks on a non-pushing path carries a device-local file state_ref", async () => {
  process.env.MINERVA_PARK_PUSH = "0";
  try {
    const runId = await parkedRun();
    const ref = stateRefOf(runId);
    assert.equal(ref.kind, "file");
    assert.equal(ref.device_local, true);
    assert.equal(ref.path, readRunRecord(runId).workspace_path);
    assert.match(ref.reason, /MINERVA_PARK_PUSH=0/);
    assert.equal(git(originRepo, "branch", "--list", `run/${runId}`), "", "nothing was pushed");
  } finally {
    delete process.env.MINERVA_PARK_PUSH;
  }
});

test("with git side effects off (PANT-2084), a park commits and pushes nothing and carries a device-local file state_ref", async () => {
  process.env[GIT_SIDE_EFFECTS_VAR] = "off";
  try {
    const runId = await parkedRun();
    const ref = stateRefOf(runId);
    assert.equal(ref.kind, "file");
    assert.equal(ref.device_local, true);
    assert.equal(ref.path, readRunRecord(runId).workspace_path);
    assert.match(ref.reason, /git side effects are off/);
    assert.equal(git(originRepo, "branch", "--list", `run/${runId}`), "", "nothing was pushed");

    // A time park asks the same switch.
    const park = parkOnCause(runId, { kind: "awaiting-time", not_before: "2026-10-31T18:00:00.000Z", renewals: 0 });
    assert.equal(park.state_ref?.kind, "file");
    assert.equal(git(originRepo, "branch", "--list", `run/${runId}`), "", "a time park pushed nothing either");
  } finally {
    process.env[GIT_SIDE_EFFECTS_VAR] = "on";
  }
});

test("a park whose push fails still parks, with a device-local file state_ref that says why", async () => {
  git(seedRepo, "remote", "set-url", "origin", join(cloneRoot, "does-not-exist.git"));
  try {
    const runId = await parkedRun();
    const ref = stateRefOf(runId);
    assert.equal(ref.kind, "file");
    assert.equal(ref.device_local, true);
    assert.match(ref.reason, /push at park failed/);
  } finally {
    git(seedRepo, "remote", "set-url", "origin", originRepo);
  }
});
