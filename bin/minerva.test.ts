// bin/minerva.test.ts — wire-protocol-skeleton story
// Spawns a real bin/minerva subprocess per AD-1 (no mocking the CLI boundary).

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCli, runCliArgs, call, createSeedRepo } from "../src/test-cli.ts";

test("capabilities returns abi_version and exits 0", () => {
  const { stdout, status } = runCli(JSON.stringify({ method: "capabilities", params: {} }));
  assert.equal(status, 0);
  const parsed = JSON.parse(stdout);
  assert.deepEqual(parsed, { result: { abi_version: "1.0.0" } });
});

test("malformed JSON on stdin returns VALIDATION_FAILED and exits 1", () => {
  const { stdout, status } = runCli("not json{{{");
  assert.equal(status, 1);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.error.code, "VALIDATION_FAILED");
});

test("envelope missing a string method returns VALIDATION_FAILED and exits 1", () => {
  const { stdout, status } = runCli(JSON.stringify({ params: {} }));
  assert.equal(status, 1);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.error.code, "VALIDATION_FAILED");
});

test("unrecognized method returns UNKNOWN_METHOD and exits 1", () => {
  const { stdout, status } = runCli(JSON.stringify({ method: "notARealMethod", params: {} }));
  assert.equal(status, 1);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.error.code, "UNKNOWN_METHOD");
});

test("error envelope always uses the closed 5-code enum, never a custom code", () => {
  const CLOSED_ENUM = new Set(["NOT_FOUND", "VALIDATION_FAILED", "WRONG_CHANNEL", "NOT_READY", "UNKNOWN_METHOD"]);
  const { stdout } = runCli("not json{{{");
  const parsed = JSON.parse(stdout);
  assert.ok(CLOSED_ENUM.has(parsed.error.code), `${parsed.error.code} must be one of the closed enum`);
});

test("pollAndResumeConsusAnswers is NOT a registered ABI method -- the Consus-coupled auto-resume methods were ripped out", () => {
  const minervaHome = mkdtempSync(join(tmpdir(), "minerva-home-poll-resume-cli-"));
  try {
    const { error, status } = call("pollAndResumeConsusAnswers", {}, { MINERVA_HOME: minervaHome });
    assert.equal(status, 1);
    assert.equal(error?.code, "UNKNOWN_METHOD");
  } finally {
    rmSync(minervaHome, { recursive: true, force: true });
  }
});

// PANT-926: the CLI/file contract for a parked run's whole open question set. A real stub-driven
// run is widened on disk to a 5-question set, then staged, edited, listed and submitted through
// the argv commands, each its own subprocess.
test("CLI round trip on a 5-question set: answer 2, edit 1 via --answers-file, stage the rest, questions, submit once", () => {
  const minervaHome = mkdtempSync(join(tmpdir(), "minerva-home-cli-stage-"));
  const seedRepo = createSeedRepo();
  const work = mkdtempSync(join(tmpdir(), "minerva-cli-stage-files-"));
  const env = { MINERVA_HOME: minervaHome, MINERVA_SEED_REPO: seedRepo };
  try {
    const started = call("startRun", { idea: "a five-question survey" }, env);
    assert.equal(started.status, 0, JSON.stringify(started));
    const runId: string = started.result.run_id;

    const recordPath = join(minervaHome, "runs", runId, "run.yaml");
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(record.status, "waiting_on_human");
    const base = record.questions[0];
    record.questions = [1, 2, 3, 4, 5].map((n) => ({
      ...base, id: `q-${n}`, text: `Survey question ${n}?`, channel: "human", status: "pending",
      set_id: "survey", required: n !== 5,
    }));
    writeFileSync(recordPath, JSON.stringify(record, null, 2));
    const turnsBefore = readTranscript(runId, minervaHome).length;

    const cli = (...args: string[]) => runCliArgs(args, env);
    const writeAnswers = (name: string, body: unknown) => {
      const path = join(work, name);
      writeFileSync(path, JSON.stringify(body));
      return path;
    };

    for (const [id, answer] of [["q-1", "teachers"], ["q-2", "friendly"]]) {
      const r = cli("answer", "--run", runId, "--question", id!, "--answer", answer!);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(JSON.parse(r.stdout).result, { run_id: runId, question_id: id });
    }

    const edit = cli("answer", "--run", runId, "--answers-file",
      writeAnswers("edit.json", { answers: [{ question_id: "q-2", answer: "formal" }], actor: "consus" }));
    assert.equal(edit.status, 0, edit.stdout + edit.stderr);
    assert.deepEqual(JSON.parse(edit.stdout).result, { run_id: runId, staged: ["q-2"], missing_required: ["q-3", "q-4"] });

    // A malformed file and a question outside the open set both exit 1 with an error code.
    const bad = cli("answer", "--run", runId, "--answers-file", writeAnswers("bad.json", { answers: [] }));
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(bad.stdout).error.code, "VALIDATION_FAILED");
    const unknown = cli("answer", "--run", runId, "--answers-file",
      writeAnswers("unknown.json", { answers: [{ question_id: "q-9", answer: "x" }] }));
    assert.equal(unknown.status, 1);
    assert.equal(JSON.parse(unknown.stdout).error.code, "NOT_FOUND");

    const rest = cli("answer", "--run", runId, "--actor", "board", "--answers-file",
      writeAnswers("rest.json", { answers: [{ question_id: "q-3", answer: "web" }, { question_id: "q-4", answer: "none" }] }));
    assert.equal(rest.status, 0, rest.stdout + rest.stderr);
    assert.deepEqual(JSON.parse(rest.stdout).result.missing_required, []);

    const listed = cli("questions", "--run", runId, "--json");
    assert.equal(listed.status, 0, listed.stdout + listed.stderr);
    const questions = JSON.parse(listed.stdout).result.questions;
    assert.deepEqual(
      questions.map((q: any) => [q.id, q.set_id, q.required, q.draft?.answer ?? null, q.draft?.actor ?? null]),
      [
        ["q-1", "survey", true, "teachers", "human"],
        ["q-2", "survey", true, "formal", "consus"],
        ["q-3", "survey", true, "web", "board"],
        ["q-4", "survey", true, "none", "board"],
        ["q-5", "survey", false, null, null],
      ],
    );
    const text = cli("questions", "--run", runId);
    assert.match(text.stdout, /q-2 \[human\] set=survey required Survey question 2\?\n\s+draft \(consus\): "formal"/);
    assert.match(text.stdout, /q-5 \[human\] set=survey optional/);

    const pending = JSON.parse(cli("pending", "--json").stdout).result.runs.find((r: any) => r.run_id === runId);
    assert.deepEqual(pending.questions.map((q: any) => [q.set_id, q.required, q.draft?.answer ?? null]).at(1), ["survey", true, "formal"]);

    const submitted = cli("submit", "--run", runId);
    assert.equal(submitted.status, 0, submitted.stdout + submitted.stderr);
    const result = JSON.parse(submitted.stdout).result;
    assert.equal(result.status, "waiting_on_human", "the stub driver parks on a follow-up question");
    assert.match(submitted.stderr, new RegExp(`Run ${runId}: waiting_on_human \\(parked on a new question set`));

    const turns = readTranscript(runId, minervaHome).slice(turnsBefore);
    assert.equal(turns.length, 1, "one submit, one driver turn");
    assert.deepEqual(turns[0].answers, [
      { question_id: "q-1", answer: "teachers" },
      { question_id: "q-2", answer: "formal" },
      { question_id: "q-3", answer: "web" },
      { question_id: "q-4", answer: "none" },
    ]);
    const after = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.deepEqual(after.questions.slice(0, 5).map((q: any) => q.status), ["answered", "answered", "answered", "answered", "superseded"], "the unanswered optional question closes with its set");

    const again = cli("submit", "--run", runId);
    assert.equal(again.status, 1, "the new set has no staged answers");
    assert.equal(JSON.parse(again.stdout).error.code, "VALIDATION_FAILED");
  } finally {
    rmSync(minervaHome, { recursive: true, force: true });
    rmSync(seedRepo, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

function readTranscript(runId: string, home: string): any[] {
  const path = join(home, "runs", runId, "transcript.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
