// stage-answers.test.ts — PANT-924 (PANT-697 stage 2): stageAnswers records partial answers and
// edits against a parked run's open question set without advancing it. Drafts hold the latest
// value, answer_log keeps every write, no driver turn ever runs, and a rejected call leaves the
// record byte-identical. Cross-process races are covered in run-record-concurrency.test.ts.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { stageAnswers, getQuestions, __setDriverForTest } from "./kickoff-engine.ts";
import { dispatch } from "./dispatch.ts";
import { readRunRecord, type Question, type RunRecord } from "./run-manager.ts";
import type { Driver } from "./driver.ts";

let minervaHome: string;
let prevHome: string | undefined;
let savedDriver: Driver;
let driverCalls = 0;

// Any driver call is a failure of the contract: staging must never drive a turn.
const spyDriver: Driver = {
  async runTurn() { driverCalls++; throw new Error("stageAnswers must not drive a turn"); },
};

before(() => {
  minervaHome = mkdtempSync(join(tmpdir(), "minerva-home-stage-answers-"));
  prevHome = process.env.MINERVA_HOME;
  process.env.MINERVA_HOME = minervaHome;
  savedDriver = __setDriverForTest(spyDriver);
});

after(() => {
  __setDriverForTest(savedDriver);
  if (prevHome === undefined) delete process.env.MINERVA_HOME;
  else process.env.MINERVA_HOME = prevHome;
  rmSync(minervaHome, { recursive: true, force: true });
});

function question(n: number, overrides: Partial<Question> = {}): Question {
  return {
    id: `q-${n}`,
    text: `Question ${n}?`,
    suggested_channel: "human",
    confidence: 0.9,
    reason: "strategic",
    channel: "human",
    status: "pending",
    set_id: "env-survey",
    required: true,
    kind: "free-text",
    options: null,
    qid: `qid-${n}`,
    ...overrides,
  };
}

// A forked run parked on a 5-question envelope set (2 optional, one single- and one multi-select),
// with an older answered question from an earlier set.
function surveyQuestions(): Question[] {
  return [
    question(0, { id: "q-0", qid: "earlier", set_id: "env-old", status: "answered" }),
    question(1),
    question(2, { required: false }),
    question(3, { kind: "single-select", options: ["web", "ios", "android"] }),
    question(4, { required: false, kind: "multi-select", options: ["blue", "green", "red"] }),
    question(5, { channel: "agent", suggested_channel: "agent" }),
  ];
}

function seedRun(overrides: Partial<RunRecord> = {}): string {
  const runId = randomUUID();
  const dir = join(minervaHome, "runs", runId);
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  const record: RunRecord = {
    run_id: runId,
    workspace_path: workspace,
    workspace_kind: "worktree",
    state_path: join(workspace, ".pHive"),
    status: "waiting_on_human",
    created_at: new Date().toISOString(),
    session_id: "sess-1",
    questions: surveyQuestions(),
    output: null,
    baseline_epic_ids: [],
    ...overrides,
  };
  writeFileSync(join(dir, "run.yaml"), JSON.stringify(record, null, 2));
  return runId;
}

function runYaml(runId: string): string {
  return readFileSync(join(minervaHome, "runs", runId, "run.yaml"), "utf8");
}

function byId(runId: string, id: string): Question {
  return readRunRecord(runId).questions.find((q) => q.id === id)!;
}

test("staging 3 of 5, editing 1, then staging the other 2 never drives and keeps every write", () => {
  const runId = seedRun();
  const callsBefore = driverCalls;

  // 3 of 5: two human questions by Minerva id and envelope qid, the agent one on its channel.
  const first = stageAnswers({
    run_id: runId, channel: "human", actor: "consus:alice",
    answers: [{ question_id: "q-1", answer: "Event organisers" }, { question_id: "qid-3", answer: "web" }],
  });
  assert.deepEqual(first, { run_id: runId, staged: ["q-1", "q-3"], missing_required: ["q-5"] });
  stageAnswers({ run_id: runId, channel: "agent", answers: [{ question_id: "q-5", answer: "Postgres" }] });
  assert.equal(readRunRecord(runId).status, "waiting_on_human");

  // Edit one.
  const edit = stageAnswers({
    run_id: runId, channel: "human", actor: "board:bob", answers: [{ question_id: "q-3", answer: "ios" }],
  });
  assert.deepEqual(edit.missing_required, []);

  // The other two (both optional).
  const rest = stageAnswers({
    run_id: runId, channel: "human",
    answers: [{ question_id: "q-2", answer: "Playful" }, { question_id: "qid-4", answer: ["blue", "red"] }],
  });
  assert.deepEqual(rest, { run_id: runId, staged: ["q-2", "q-4"], missing_required: [] });

  assert.equal(driverCalls, callsBefore, "no driver call may happen while staging");
  const record = readRunRecord(runId);
  assert.equal(record.status, "waiting_on_human");
  assert.equal(record.session_id, "sess-1");
  for (const q of record.questions.slice(1)) assert.equal(q.status, "pending", `${q.id} must stay pending`);
  assert.equal(record.questions[0]!.status, "answered");
  assert.equal(record.questions[0]!.draft, undefined);

  // Each draft holds the latest value; answer_log holds every write.
  assert.equal(byId(runId, "q-1").draft?.answer, "Event organisers");
  assert.equal(byId(runId, "q-1").draft?.actor, "consus:alice");
  assert.equal(byId(runId, "q-3").draft?.answer, "ios");
  assert.equal(byId(runId, "q-3").draft?.actor, "board:bob");
  assert.deepEqual(byId(runId, "q-3").answer_log?.map((e) => [e.answer, e.actor]), [["web", "consus:alice"], ["ios", "board:bob"]]);
  assert.deepEqual(byId(runId, "q-4").draft?.answer, ["blue", "red"]);
  assert.equal(byId(runId, "q-2").draft?.actor, "human", "actor defaults to the channel");
  assert.equal(byId(runId, "q-5").draft?.actor, "agent");
  const total = record.questions.reduce((n, q) => n + (q.answer_log?.length ?? 0), 0);
  assert.equal(total, 6, "answer_log must hold all six writes");
  for (const q of record.questions.slice(1)) {
    assert.ok(q.draft && !Number.isNaN(Date.parse(q.draft.staged_at)));
    assert.equal(q.answer_log!.at(-1)!.at, q.draft.staged_at);
  }

  // getQuestions exposes the answer state to any surface.
  const human = getQuestions({ run_id: runId, channel: "human" }).questions as Question[];
  assert.deepEqual(human.map((q) => q.id), ["q-1", "q-2", "q-3", "q-4"]);
  for (const q of human) {
    assert.equal(q.set_id, "env-survey");
    assert.equal(typeof q.required, "boolean");
    assert.ok(q.draft);
  }
});

test("a rejected call leaves the record unchanged: NOT_FOUND, WRONG_CHANNEL, VALIDATION_FAILED", () => {
  const runId = seedRun();
  stageAnswers({ run_id: runId, channel: "human", answers: [{ question_id: "q-1", answer: "kept" }] });
  const before = runYaml(runId);
  const rejects = (params: Record<string, unknown>, code: string) => {
    assert.throws(() => stageAnswers({ run_id: runId, channel: "human", ...params }), (e: any) => e.code === code, code);
    assert.equal(runYaml(runId), before, `record must be unchanged after ${code}`);
  };

  // Unknown id -- even when other entries in the same call are valid (all or nothing).
  rejects({ answers: [{ question_id: "q-2", answer: "x" }, { question_id: "q-99", answer: "x" }] }, "NOT_FOUND");
  // An answered question from an earlier set is not in the open set.
  rejects({ answers: [{ question_id: "q-0", answer: "x" }] }, "NOT_FOUND");
  rejects({ answers: [{ question_id: "earlier", answer: "x" }] }, "NOT_FOUND");
  // Per-question channel.
  rejects({ answers: [{ question_id: "q-2", answer: "x" }, { question_id: "q-5", answer: "x" }] }, "WRONG_CHANNEL");
  // Answer shape vs kind/options.
  rejects({ answers: [{ question_id: "q-3", answer: "desktop" }] }, "VALIDATION_FAILED");
  rejects({ answers: [{ question_id: "q-3", answer: ["web"] }] }, "VALIDATION_FAILED");
  rejects({ answers: [{ question_id: "q-4", answer: "blue" }] }, "VALIDATION_FAILED");
  rejects({ answers: [{ question_id: "q-4", answer: [] }] }, "VALIDATION_FAILED");
  rejects({ answers: [{ question_id: "q-4", answer: ["blue", "purple"] }] }, "VALIDATION_FAILED");
  rejects({ answers: [{ question_id: "q-4", answer: ["blue", "blue"] }] }, "VALIDATION_FAILED");
  rejects({ answers: [{ question_id: "q-1", answer: "  " }] }, "VALIDATION_FAILED");
  rejects({ answers: [{ question_id: "q-1", answer: 7 }] }, "VALIDATION_FAILED");
  // The same question twice in one call (by id and by qid).
  rejects({ answers: [{ question_id: "q-1", answer: "a" }, { question_id: "qid-1", answer: "b" }] }, "VALIDATION_FAILED");
  // Malformed params.
  rejects({ answers: [] }, "VALIDATION_FAILED");
  rejects({ answers: [{ answer: "x" }] }, "VALIDATION_FAILED");
  rejects({ channel: "board", answers: [{ question_id: "q-1", answer: "x" }] }, "VALIDATION_FAILED");
  rejects({ actor: "", answers: [{ question_id: "q-1", answer: "x" }] }, "VALIDATION_FAILED");
});

test("a run that is not parked gives VALIDATION_FAILED and is unchanged", () => {
  for (const status of ["in_progress", "complete", "aborted"] as const) {
    const runId = seedRun({ status });
    const before = runYaml(runId);
    assert.throws(
      () => stageAnswers({ run_id: runId, channel: "human", answers: [{ question_id: "q-1", answer: "x" }] }),
      (e: any) => e.code === "VALIDATION_FAILED" && /waiting_on_human/.test(e.message),
    );
    assert.equal(runYaml(runId), before);
  }
});

test("a run claimed for resume is NOT_READY and unchanged", () => {
  const runId = seedRun({ claimed_by: "other-host" });
  const before = runYaml(runId);
  assert.throws(
    () => stageAnswers({ run_id: runId, channel: "human", answers: [{ question_id: "q-1", answer: "x" }] }),
    (e: any) => e.code === "NOT_READY",
  );
  assert.equal(runYaml(runId), before);
});

test("a prose question (set of 1, no kind, no required flag) takes free text and counts as required", () => {
  const runId = seedRun({
    questions: [question(1, { set_id: "q-1", required: undefined, kind: undefined, options: undefined, qid: undefined })],
  });
  assert.throws(
    () => stageAnswers({ run_id: runId, channel: "human", answers: [{ question_id: "q-1", answer: ["a"] }] }),
    (e: any) => e.code === "VALIDATION_FAILED",
  );
  const result = stageAnswers({ run_id: runId, channel: "human", answers: [{ question_id: "q-1", answer: "SQLite" }] });
  assert.deepEqual(result.missing_required, []);
  assert.equal(byId(runId, "q-1").draft?.answer, "SQLite");
});

test("records written before set_id existed still stage against their pending questions", () => {
  const legacy = surveyQuestions().slice(1, 3).map(({ set_id: _s, required: _r, ...q }) => q as Question);
  const runId = seedRun({ questions: legacy });
  const result = stageAnswers({ run_id: runId, channel: "human", answers: [{ question_id: "q-2", answer: "x" }] });
  assert.deepEqual(result, { run_id: runId, staged: ["q-2"], missing_required: ["q-1"] });
});

test("dispatch routes stageAnswers, guards run_id shape, and reports NOT_FOUND for an unknown run", async () => {
  const runId = seedRun();
  const ok = await dispatch({
    method: "stageAnswers",
    params: { run_id: runId, channel: "human", answers: [{ question_id: "qid-1", answer: "yes" }] },
  });
  assert.deepEqual(ok, { result: { run_id: runId, staged: ["q-1"], missing_required: ["q-3", "q-5"] } });

  const badId = await dispatch({ method: "stageAnswers", params: { run_id: "../etc", channel: "human", answers: [] } });
  assert.ok("error" in badId && badId.error.code === "VALIDATION_FAILED");

  const missing = await dispatch({
    method: "stageAnswers",
    params: { run_id: randomUUID(), channel: "human", answers: [{ question_id: "q-1", answer: "x" }] },
  });
  assert.ok("error" in missing && missing.error.code === "NOT_FOUND");
});
