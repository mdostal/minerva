// park.test.ts — PANT-1930: parkRun writes a portable bundle for a run waiting on a human and
// pushes the workspace branch, failing loudly when the work can't be made durable. Driven by a
// scripted fake Driver over a real git worktree whose seed repo has a bare `origin`.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse as yamlParse, stringify as yamlStringify } from "yaml";
import { startRun, getQuestions, stageAnswer, stageEdit, submitStaged, __setDriverForTest } from "./kickoff-engine.ts";
import { readRunRecord, updateRunRecord, readTranscript } from "./run-manager.ts";
import { parkRun, defaultParkDir, BUNDLE_FILES, PARK_BUNDLE_FORMAT } from "./park.ts";
import { MinervaError } from "./errors.ts";
import { createSeedRepo } from "./test-cli.ts";
import type { Driver, DriverInput, DriverResult } from "./driver.ts";

let minervaHome: string;
let seedRepo: string;
let originRepo: string;
let outRoot: string;
let savedDriver: Driver | undefined;
let previousSeedRepo: string | undefined;
let previousHome: string | undefined;

class HumanQuestionDriver implements Driver {
  turns = 0;
  async runTurn(_input: DriverInput): Promise<DriverResult> {
    this.turns++;
    return {
      session_id: "sess-park",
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

const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

before(() => {
  previousHome = process.env.MINERVA_HOME;
  minervaHome = mkdtempSync(join(tmpdir(), "minerva-home-park-"));
  process.env.MINERVA_HOME = minervaHome;
  seedRepo = createSeedRepo();
  originRepo = mkdtempSync(join(tmpdir(), "minerva-park-origin-"));
  execFileSync("git", ["init", "-q", "--bare", originRepo]);
  git(seedRepo, "remote", "add", "origin", originRepo);
  git(seedRepo, "push", "-q", "origin", "dev");
  previousSeedRepo = process.env.MINERVA_SEED_REPO;
  process.env.MINERVA_SEED_REPO = seedRepo;
  outRoot = mkdtempSync(join(tmpdir(), "minerva-park-out-"));
  savedDriver = __setDriverForTest(new HumanQuestionDriver());
});

after(() => {
  if (savedDriver) __setDriverForTest(savedDriver);
  for (const d of [minervaHome, seedRepo, originRepo, outRoot]) rmSync(d, { recursive: true, force: true });
  if (previousSeedRepo) process.env.MINERVA_SEED_REPO = previousSeedRepo;
  else delete process.env.MINERVA_SEED_REPO;
  if (previousHome === undefined) delete process.env.MINERVA_HOME;
  else process.env.MINERVA_HOME = previousHome;
});

async function waitingRun(): Promise<string> {
  const { run_id } = (await startRun({ idea: "a tiny CLI todo app", defaults: { mode: "off" } })) as { run_id: string };
  assert.equal(readRunRecord(run_id).status, "waiting_on_human");
  return run_id;
}

test("parkRun round-trip: bundle carries every file, portable paths, and a pushed workspace pointer", async () => {
  const runId = await waitingRun();
  const record = readRunRecord(runId);
  // Uncommitted plan work in the workspace must be snapshotted and pushed, not lost.
  mkdirSync(record.state_path, { recursive: true });
  writeFileSync(join(record.state_path, "notes.md"), "draft plan\n");

  const out = join(outRoot, "bundle-1");
  const result = parkRun({ run_id: runId, out });

  assert.equal(result.bundle_path, out);
  assert.deepEqual(readdirSync(out).sort(), [...BUNDLE_FILES].map((f) => f.replace(/\/$/, "")).sort());

  const manifest = yamlParse(readFileSync(join(out, "manifest.yaml"), "utf8"));
  assert.equal(manifest.format, PARK_BUNDLE_FORMAT);
  assert.equal(manifest.run_id, runId);
  assert.equal(manifest.status, "waiting_on_human");
  assert.equal(manifest.transcript_turns, result.transcript_turns);

  // run.yaml: same run, no host paths anywhere.
  const runYaml = readFileSync(join(out, "run.yaml"), "utf8");
  const portable = JSON.parse(runYaml);
  assert.equal(portable.run_id, runId);
  assert.equal(portable.workspace_path, "workspace");
  assert.equal(portable.state_path, ".pHive");
  assert.equal(portable.park, undefined);
  assert.ok(!runYaml.includes(minervaHome), "run.yaml must not contain the host MINERVA_HOME");
  assert.ok(!runYaml.includes(seedRepo), "run.yaml must not contain the host seed repo path");

  // questions.yaml: the pending human question survives.
  const questions = yamlParse(readFileSync(join(out, "questions.yaml"), "utf8"));
  assert.equal(questions.pending.length, 1);
  assert.equal(questions.pending[0].id, (getQuestions({ run_id: runId, channel: "human" }) as { questions: { id: string }[] }).questions[0]!.id);

  // transcript.jsonl: byte copy of the run's transcript, with the start turn in it.
  const { entries } = readTranscript(runId);
  assert.ok(entries.length >= 1);
  assert.equal(entries[0]!.kind, "start");
  assert.equal(readFileSync(join(out, "transcript.jsonl"), "utf8"), readFileSync(join(minervaHome, "runs", runId, "transcript.jsonl"), "utf8"));

  // plan-state/: copy of state_path.
  assert.equal(readFileSync(join(out, "plan-state", "notes.md"), "utf8"), "draft plan\n");

  // workspace.yaml: the branch is on origin at exactly the recorded sha.
  const ws = yamlParse(readFileSync(join(out, "workspace.yaml"), "utf8"));
  assert.equal(ws.base_branch, "dev");
  assert.equal(ws.branch, `run/${runId}`);
  assert.equal(ws.pushed, true);
  assert.equal(ws.head_sha, git(record.workspace_path, "rev-parse", "HEAD"));
  assert.equal(git(originRepo, "rev-parse", `refs/heads/run/${runId}`), ws.head_sha);
  assert.equal(git(record.workspace_path, "status", "--porcelain"), "", "dirty work was committed before the push");
  assert.ok(git(originRepo, "ls-tree", "-r", "--name-only", ws.head_sha).includes(".pHive/notes.md"));

  const resume = readFileSync(join(out, "RESUME.md"), "utf8");
  assert.ok(resume.includes(`run/${runId}`));
  assert.ok(resume.includes("What is the product strategy"));

  // The run record remembers where it was parked; the run itself is still waiting on the human.
  const after = readRunRecord(runId);
  assert.equal(after.status, "waiting_on_human");
  assert.equal(after.park?.bundle_path, out);
  assert.equal(after.park?.head_sha, ws.head_sha);
  assert.equal(after.park?.pushed, true);

  // Parking again replaces the bundle in place.
  const again = parkRun({ run_id: runId, out });
  assert.equal(again.bundle_path, out);
  assert.deepEqual(readdirSync(out).sort(), [...BUNDLE_FILES].map((f) => f.replace(/\/$/, "")).sort());
});

test("parkRun defaults the bundle to $MINERVA_HOME/parked/<run_id>", async () => {
  const runId = await waitingRun();
  const result = parkRun({ run_id: runId });
  assert.equal(result.bundle_path, defaultParkDir(runId));
  assert.equal(result.bundle_path, join(minervaHome, "parked", runId));
  assert.ok(existsSync(join(result.bundle_path, "manifest.yaml")));
});

const isValidation = (re: RegExp) => (e: unknown) =>
  e instanceof MinervaError && e.code === "VALIDATION_FAILED" && re.test(e.message);

test("parkRun refuses a run that is not waiting_on_human, and writes nothing", async () => {
  const runId = await waitingRun();
  updateRunRecord(runId, { status: "in_progress" });
  const out = join(outRoot, "not-waiting");
  assert.throws(() => parkRun({ run_id: runId, out }), isValidation(/only a run waiting_on_human can be parked/));
  assert.ok(!existsSync(out));
});

test("parkRun validates its params", () => {
  assert.throws(() => parkRun({}), isValidation(/string run_id/));
  assert.throws(() => parkRun({ run_id: "x", out: "" }), isValidation(/`out`/));
  assert.throws(() => parkRun({ run_id: "x", push: "yes" }), isValidation(/`push`/));
});

test("parkRun fails loudly when the branch cannot be pushed, and writes no bundle", async () => {
  const runId = await waitingRun();
  const ws = readRunRecord(runId).workspace_path;
  const original = git(seedRepo, "remote", "get-url", "origin");
  try {
    git(seedRepo, "remote", "set-url", "origin", join(outRoot, "does-not-exist.git"));
    const out = join(outRoot, "unpushable");
    assert.throws(() => parkRun({ run_id: runId, out }), isValidation(/Cannot park run/));
    assert.ok(!existsSync(out), "no bundle for unpushable work");
    assert.equal(readRunRecord(runId).park, undefined);

    git(seedRepo, "remote", "remove", "origin");
    assert.throws(() => parkRun({ run_id: runId, out }), isValidation(/origin/));
    assert.ok(!existsSync(out));

    // push:false parks locally without a remote, and says so.
    const local = parkRun({ run_id: runId, out, push: false });
    assert.equal(local.workspace.pushed, false);
    assert.equal(local.workspace.head_sha, git(ws, "rev-parse", "HEAD"));
  } finally {
    try {
      git(seedRepo, "remote", "remove", "origin");
    } catch {
      // already removed
    }
    git(seedRepo, "remote", "add", "origin", original);
  }
});

test("parkRun refuses a detached HEAD workspace", async () => {
  const runId = await waitingRun();
  const ws = readRunRecord(runId).workspace_path;
  git(ws, "checkout", "-q", "--detach");
  assert.throws(() => parkRun({ run_id: runId, out: join(outRoot, "detached") }), isValidation(/detached/i));
});

test("staging validates question and channel, persists edits, and submits the batch in one turn", async () => {
  const turns: DriverInput[] = [];
  let fail = false;
  const prev = __setDriverForTest({
    async runTurn(input) {
      turns.push(input);
      if (fail) throw new Error("provider unavailable");
      return {
        session_id: "stage-session",
        raw_result: turns.length === 1 ? JSON.stringify({
          set_id: "design",
          questions: ["Storage", "Regions"].map((text) => ({
            text, qid: text, required: true, suggested_channel: "human", confidence: 0.2, reason: "design",
          })),
        }) : JSON.stringify({
          question: "What is next?", suggested_channel: "human", confidence: 0.2, reason: "design",
        }),
      };
    },
  });
  try {
    const run_id = await waitingRun();
    const first = { run_id, channel: "human", question_id: "q-1" };
    const second = { run_id, channel: "human", question_id: "q-2" };
    assert.throws(() => stageAnswer({ ...first, channel: "agent", answer: "SQLite" }), /WRONG_CHANNEL|on channel/);
    assert.throws(() => stageAnswer({ ...first, question_id: "missing", answer: "SQLite" }), /No pending question/);
    assert.throws(() => stageEdit({ ...first, path: "../outside", content: "draft" }), /relative to plan-state/);
    stageAnswer({ ...first, answer: "Temporary choice" });
    stageAnswer({ ...first, answer: "SQLite" });
    const parked = parkRun({ run_id });
    stageEdit({ ...second, path: "decisions/notes.md", content: "Keep the existing draft" });

    // A human can supply the second answer directly in the portable questions file.
    const path = join(parked.bundle_path, "questions.yaml");
    const questions = yamlParse(readFileSync(path, "utf8"));
    questions.pending[1].answer = ["EU", "US"];
    writeFileSync(path, yamlStringify(questions));
    assert.equal(questions.pending[0].answer, "SQLite");
    assert.equal(turns.length, 1);
    assert.equal(readTranscript(run_id).entries.length, 1);
    assert.deepEqual(readRunRecord(run_id).questions.map((q) => q.status), ["pending", "pending"]);

    fail = true;
    await assert.rejects(submitStaged({ run_id }), /provider unavailable/);
    assert.deepEqual(readRunRecord(run_id).questions.map((q) => q.status), ["pending", "pending"]);
    assert.equal(readTranscript(run_id).entries.length, 1);

    fail = false;
    const result = await submitStaged({ run_id });
    assert.equal(result.status, "waiting_on_human");
    assert.equal(turns.length, 3, "retry adds one combined driver turn");
    assert.equal(turns[2]!.sessionId, "stage-session");
    assert.match(turns[2]!.prompt, /"question":"Storage","answer":"SQLite"/);
    assert.match(turns[2]!.prompt, /"question":"Regions","answer":\["EU","US"\]/);
    const current = readRunRecord(run_id);
    assert.equal(readFileSync(join(current.state_path, "decisions/notes.md"), "utf8"), "Keep the existing draft");
    assert.deepEqual(current.questions.map((q) => q.status), ["answered", "answered", "pending"]);
    assert.deepEqual(readTranscript(run_id).entries[1]!.answers, [
      { question_id: "q-1", answer: "SQLite" }, { question_id: "q-2", answer: ["EU", "US"] },
    ]);

    await assert.rejects(submitStaged({ run_id }), /No staged answers/);
    stageAnswer({ ...first, question_id: "q-3", answer: "Continue" });
    assert.equal(turns.length, 3);
    await submitStaged({ run_id });
    assert.equal(turns.length, 4);
  } finally {
    __setDriverForTest(prev);
  }
});
