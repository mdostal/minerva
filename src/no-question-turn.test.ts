// no-question-turn.test.ts — PANT-2968: a turn that produced no question must not park the run on
// one. Regression input is the text five real runs sat parked on (tests/fixtures).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { getRunStatus, readRunRecord, type Question, type RunRecord } from "./run-manager.ts";
import { getQuestions, recordTurn, retractQuestion, submitAnswers } from "./kickoff-engine.ts";
import { MinervaError } from "./errors.ts";
import { dispatch } from "./dispatch.ts";
import { FALSE_PARK_TEXTS } from "../tests/fixtures/pant-2968-false-park-texts.ts";
import { SAFE_DEFAULT_REASON } from "./escalation-classification.ts";

let minervaHome: string;
let prevHome: string | undefined;

before(() => {
  minervaHome = mkdtempSync(join(tmpdir(), "minerva-home-no-question-"));
  prevHome = process.env.MINERVA_HOME;
  process.env.MINERVA_HOME = minervaHome;
});

after(() => {
  if (prevHome === undefined) delete process.env.MINERVA_HOME;
  else process.env.MINERVA_HOME = prevHome;
  rmSync(minervaHome, { recursive: true, force: true });
});

function seedRun(overrides: Partial<RunRecord> = {}): string {
  const runId = randomUUID();
  const dir = join(minervaHome, "runs", runId);
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  const record: RunRecord = {
    run_id: runId,
    workspace_path: workspace,
    workspace_kind: "fresh_init",
    state_path: join(workspace, ".pHive"),
    status: "in_progress",
    created_at: new Date().toISOString(),
    session_id: "sess-1",
    questions: [],
    output: null,
    baseline_epic_ids: [],
    ...overrides,
  };
  writeFileSync(join(dir, "run.yaml"), JSON.stringify(record, null, 2));
  return runId;
}

const noQuestion = (text: string) =>
  JSON.stringify({ turn_outcome: "no_question", question: text, suggested_channel: "human", confidence: 0.9, reason: "nothing is being asked" });

const pendingOf = (runId: string): Question[] => readRunRecord(runId).questions.filter((q) => q.status === "pending");

for (const text of FALSE_PARK_TEXTS) {
  test(`a no_question turn leaves no pending question and stalls the run: ${text}`, async () => {
    const runId = seedRun();
    await recordTurn(runId, noQuestion(text), { prompt: "p", session_id: "sess-1", kind: "start" });
    const record = readRunRecord(runId);
    assert.deepEqual(record.questions, []);
    assert.equal(record.status, "stalled");
    assert.equal(record.open_park ?? null, null);
    assert.equal(record.stall?.kind, "no-question");
    assert.equal(record.stall?.text, text);
    assert.deepEqual((getQuestions({ run_id: runId, channel: "human" }) as { questions: unknown[] }).questions, []);
    const status = getRunStatus({ run_id: runId }) as { status: string; park: unknown; stall: { text: string } };
    assert.equal(status.status, "stalled");
    assert.equal(status.park, null);
    assert.equal(status.stall.text, text);
  });

  test(`an unparseable turn still parks, marked as a zero-confidence passthrough: ${text}`, async () => {
    const runId = seedRun();
    await recordTurn(runId, text, { prompt: "p", session_id: "sess-1", kind: "start" });
    const record = readRunRecord(runId);
    assert.equal(record.status, "waiting_on_human");
    const [q] = pendingOf(runId);
    assert.equal(q!.text, text);
    assert.equal(q!.extraction, "passthrough");
    assert.equal(q!.confidence, 0);
    assert.equal(q!.channel, "human");
  });
}

test("a parsed question parks as before and is marked extraction 'parsed'", async () => {
  const runId = seedRun();
  await recordTurn(
    runId,
    JSON.stringify({ turn_outcome: "question", question: FALSE_PARK_TEXTS[4], suggested_channel: "human", confidence: 0.8, reason: "irreversible" }),
    { prompt: "p", session_id: "sess-1", kind: "start" },
  );
  const record = readRunRecord(runId);
  assert.equal(record.status, "waiting_on_human");
  assert.equal(record.questions[0]!.extraction, "parsed");
  assert.equal(record.open_park?.reason.kind, "awaiting-answer");
  assert.equal(record.stall ?? null, null);
});

test("a resumed turn that asks nothing settles its answer and stalls instead of re-parking", async () => {
  const runId = seedRun();
  await recordTurn(runId, JSON.stringify({ question: "Which database?", suggested_channel: "human", confidence: 0.8, reason: "r" }));
  await recordTurn(runId, noQuestion(FALSE_PARK_TEXTS[1]), undefined, {
    answered: "q-1",
    patch: { session_id: "sess-2", resuming: null, open_park: null, last_resumed_epoch: 1 },
  });
  const record = readRunRecord(runId);
  assert.equal(record.status, "stalled");
  assert.equal(record.session_id, "sess-2");
  assert.deepEqual(record.questions.map((q) => q.status), ["answered"]);
  assert.equal(record.open_park, null);
});

test("retractQuestion withdraws a false park: the question is kept as retracted and the run stalls", async () => {
  const runId = seedRun();
  await recordTurn(runId, FALSE_PARK_TEXTS[2]);
  const out = retractQuestion({ run_id: runId, question_id: "q-1", reason: "idle notice, not a question", actor: "tester" }) as {
    status: string; pending_questions: string[];
  };
  assert.equal(out.status, "stalled");
  assert.deepEqual(out.pending_questions, []);
  const record = readRunRecord(runId);
  assert.equal(record.status, "stalled");
  assert.equal(record.open_park, null);
  assert.equal(record.questions[0]!.status, "retracted");
  assert.equal(record.questions[0]!.text, FALSE_PARK_TEXTS[2]);
  assert.equal(record.questions[0]!.retraction?.actor, "tester");
  assert.equal(record.questions[0]!.retraction?.reason, "idle notice, not a question");
  assert.deepEqual(record.stall && { kind: record.stall.kind, question_id: record.stall.question_id }, { kind: "retracted", question_id: "q-1" });
  // Idempotent: a second retract changes nothing and does not throw.
  retractQuestion({ run_id: runId, question_id: "q-1", reason: "again" });
  assert.equal(readRunRecord(runId).questions[0]!.retraction?.reason, "idle notice, not a question");
  // A late answer to it is recorded as stale, never applied and never driven as a turn.
  const late = await submitAnswers({ run_id: runId, channel: "human", answers: [{ question_id: "q-1", answer: "yes" }] });
  assert.equal(late.outcome, "stale_handle");
  assert.equal(readRunRecord(runId).stale_answers?.length, 1);
  assert.equal(readRunRecord(runId).status, "stalled");
});

test("retracting one of several pending questions keeps the run parked on the rest", async () => {
  const runId = seedRun();
  await recordTurn(runId, JSON.stringify({
    set_id: "env-1",
    questions: [
      { text: "Which database?", qid: "a", required: true, suggested_channel: "human", confidence: 0.8, reason: "r" },
      { text: "Idle, nothing to do.", qid: "b", required: false, suggested_channel: "human", confidence: 0.8, reason: "r" },
    ],
  }));
  const before = readRunRecord(runId);
  const out = retractQuestion({ run_id: runId, question_id: "q-2", reason: "not a question" }) as { status: string };
  assert.equal(out.status, "waiting_on_human");
  const record = readRunRecord(runId);
  assert.deepEqual(record.questions.map((q) => q.status), ["pending", "retracted"]);
  assert.equal(record.open_park?.epoch, before.open_park?.epoch);
  assert.deepEqual(record.open_park?.reason, { kind: "awaiting-answer", question_id: "q-1", open_qids: ["q-1"] });
});

test("retractQuestion refuses without a reason, on an unknown question, on an answered one and on a finished run", async () => {
  const runId = seedRun();
  await recordTurn(runId, FALSE_PARK_TEXTS[0]);
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      assert.ok(e instanceof MinervaError);
      return e.code;
    }
    return "no error";
  };
  assert.equal(code(() => retractQuestion({ run_id: runId, question_id: "q-1" })), "VALIDATION_FAILED");
  assert.equal(code(() => retractQuestion({ run_id: runId, question_id: "q-9", reason: "x" })), "NOT_FOUND");
  const answered = seedRun({
    status: "waiting_on_human",
    questions: [{ id: "q-1", text: "t", suggested_channel: "human", confidence: 1, reason: "", channel: "human", status: "answered" }],
  });
  assert.equal(code(() => retractQuestion({ run_id: answered, question_id: "q-1", reason: "x" })), "NOT_READY");
  const done = seedRun({
    status: "aborted",
    questions: [{ id: "q-1", text: "t", suggested_channel: "human", confidence: 0, reason: "", channel: "human", status: "pending" }],
  });
  assert.equal(code(() => retractQuestion({ run_id: done, question_id: "q-1", reason: "x" })), "NOT_READY");
  assert.equal(readRunRecord(runId).status, "waiting_on_human");
});

// The path for the runs already parked: a record written before `extraction` existed, parked on
// one of the five texts, is withdrawn through the ABI and can then be closed.
for (const text of FALSE_PARK_TEXTS) {
  test(`an already-parked run is re-classified through the ABI and closed: ${text}`, async () => {
    const runId = seedRun({
      status: "waiting_on_human",
      questions: [{ id: "q-1", text, suggested_channel: "human", confidence: 0, reason: SAFE_DEFAULT_REASON, channel: "human", status: "pending" }],
    });
    const retracted = await dispatch({ method: "retractQuestion", params: { run_id: runId, question_id: "q-1", reason: "not a question", actor: "test" } });
    assert.ok("result" in retracted, JSON.stringify(retracted));
    assert.equal(retracted.result.status, "stalled");
    assert.deepEqual(retracted.result.pending_questions, []);
    assert.equal((getRunStatus({ run_id: runId }) as { status: string }).status, "stalled");
    const aborted = await dispatch({ method: "abortRun", params: { run_id: runId } });
    assert.ok("result" in aborted, JSON.stringify(aborted));
    assert.equal(readRunRecord(runId).status, "aborted");
  });
}

test("retractQuestion rejects a run_id that is not a UUID at the ABI boundary", async () => {
  const response = await dispatch({ method: "retractQuestion", params: { run_id: "../x", question_id: "q-1", reason: "r" } });
  assert.ok("error" in response);
  assert.equal(response.error.code, "VALIDATION_FAILED");
});
