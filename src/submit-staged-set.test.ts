// submit-staged-set.test.ts — PANT-925: one explicit submit resumes the run once with the whole
// open question set, whichever staging call recorded the answers. Driven through the real
// ForkedHiveDriver envelope code, with only its live CLI calls (dispatchFresh, classify) replaced.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { startRun, submitAnswers, submitStaged, stageAnswer, stageAnswers, __setDriverForTest } from "./kickoff-engine.ts";
import { MinervaError } from "./errors.ts";
import { readRunRecord, runDir } from "./run-manager.ts";
import { createSeedRepo } from "./test-cli.ts";
import { ForkedHiveDriver, type Driver, type DriverResult } from "./driver.ts";

let minervaHome: string;
let seedRepo: string;
let savedDriver: Driver | undefined;
let previousSeedRepo: string | undefined;

before(() => {
  minervaHome = mkdtempSync(join(tmpdir(), "minerva-home-submit-staged-"));
  process.env.MINERVA_HOME = minervaHome;
  seedRepo = createSeedRepo();
  previousSeedRepo = process.env.MINERVA_SEED_REPO;
  process.env.MINERVA_SEED_REPO = seedRepo;
});

after(() => {
  if (savedDriver) __setDriverForTest(savedDriver);
  rmSync(minervaHome, { recursive: true, force: true });
  rmSync(seedRepo, { recursive: true, force: true });
  if (previousSeedRepo) process.env.MINERVA_SEED_REPO = previousSeedRepo;
  else delete process.env.MINERVA_SEED_REPO;
});

interface Spec { qid: string; text: string; required: boolean }

const envelopePath = (cwd: string, id: string) => join(cwd, ".pHive", "questions", `plan-${id}.yaml`);

function writeEnvelope(cwd: string, id: string, questions: Spec[]): void {
  mkdirSync(join(cwd, ".pHive", "questions"), { recursive: true });
  writeFileSync(
    envelopePath(cwd, id),
    stringifyYaml({
      id, skill: "plan", phase: "survey", status: "pending",
      provenance: { raised_by: "plan", raised_at: "2026-09-28T00:00:00Z" },
      deadline: "2026-09-29T00:00:00Z", renewal_count: 0,
      questions: questions.map((q) => ({ ...q, kind: "free-text", options: null, answer: null })),
    }),
  );
}

// Every question required, so the set closes only when all five are answered.
const SURVEY: Spec[] = [
  { qid: "audience", text: "Who is the audience?", required: true },
  { qid: "tone", text: "Any tone preference?", required: true },
  { qid: "platform", text: "Which platform first?", required: true },
  { qid: "branding", text: "Any branding constraints?", required: true },
  { qid: "launch", text: "When is launch?", required: true },
];

class ScriptedForkedDriver extends ForkedHiveDriver {
  dispatches = 0;
  constructor(private readonly turns: ((cwd: string) => void)[]) {
    super();
  }
  protected override async dispatchFresh(cwd: string, skillPrompt: string): Promise<DriverResult> {
    const turn = this.turns[this.dispatches++];
    if (!turn) throw new Error(`unexpected dispatch #${this.dispatches}`);
    turn(cwd);
    return this.surfaceNextQuestion(cwd, skillPrompt);
  }
  protected override async classify() {
    return { suggested_channel: "human" as const, confidence: 0.4, reason: "scripted" };
  }
}

// Turn 1 parks SURVEY; the closing turn captures the answered envelope and raises one follow-up.
function surveyDriver(extra: ((cwd: string) => void)[] = []) {
  const seen: { envelope?: any } = {};
  const close = (cwd: string) => {
    seen.envelope = parseYaml(readFileSync(envelopePath(cwd, "env-1"), "utf8"));
    rmSync(envelopePath(cwd, "env-1"));
    writeEnvelope(cwd, "env-2", [{ qid: "confirm", text: "Ship it?", required: true }]);
  };
  const d = new ScriptedForkedDriver([(cwd) => writeEnvelope(cwd, "env-1", SURVEY), ...extra, close]);
  return { d, seen };
}

async function startForkedRun(d: Driver): Promise<string> {
  const prev = __setDriverForTest(d);
  savedDriver = savedDriver ?? prev;
  const { run_id } = (await startRun({ idea: "a five-question survey", defaults: { mode: "off" } })) as { run_id: string };
  return run_id;
}

const envAnswers = (env: any) => env.questions.map((q: any) => [q.qid, q.answer]);
const statusById = (runId: string) => Object.fromEntries(readRunRecord(runId).questions.map((q) => [q.id, q.status]));

test("AC1: stageAnswers 3, edit 1, then the last 2; submitStaged dispatches once with the latest answers", async () => {
  const { d, seen } = surveyDriver();
  const runId = await startForkedRun(d);
  assert.equal(d.dispatches, 1);

  stageAnswers({ run_id: runId, channel: "human", answers: [
    { question_id: "q-1", answer: "teachers" },
    { question_id: "q-2", answer: "friendly" },
    { question_id: "q-3", answer: "web" },
  ] });
  stageAnswers({ run_id: runId, channel: "human", answers: [{ question_id: "q-2", answer: "formal" }] });
  stageAnswers({ run_id: runId, channel: "human", answers: [
    { question_id: "q-4", answer: "none" },
    { question_id: "q-5", answer: "May" },
  ] });
  assert.equal(d.dispatches, 1, "staging never drives");

  await submitStaged({ run_id: runId });
  assert.equal(d.dispatches, 2, "one submit, one dispatchFresh");
  assert.equal(seen.envelope.status, "answered");
  assert.deepEqual(envAnswers(seen.envelope), [
    ["audience", "teachers"], ["tone", "formal"], ["platform", "web"], ["branding", "none"], ["launch", "May"],
  ]);
  const record = readRunRecord(runId);
  const log = Object.fromEntries(record.questions.map((q) => [q.id, (q.answer_log ?? []).map((e) => e.answer)]));
  assert.deepEqual(log["q-2"], ["friendly", "formal"], "answer_log keeps every write");
  assert.equal(Object.values(log).flat().length, 6);
  assert.deepEqual(statusById(runId), {
    "q-1": "answered", "q-2": "answered", "q-3": "answered", "q-4": "answered", "q-5": "answered", "q-6": "pending",
  });
  assert.equal(record.questions.find((q) => q.id === "q-2")!.answer, "formal");
});

test("AC2: stageAnswer + stageAnswers + a hand edit in questions.yaml submit as one set with one dispatch", async () => {
  const { d, seen } = surveyDriver();
  const runId = await startForkedRun(d);

  assert.deepEqual(stageAnswer({ run_id: runId, question_id: "q-1", channel: "human", answer: "teachers" }), {
    run_id: runId, question_id: "q-1",
  });
  stageAnswers({ run_id: runId, channel: "human", answers: [
    { question_id: "q-3", answer: "web" },
    { question_id: "q-5", answer: "May" },
  ] });
  // The single store: both staging calls show up as answers in questions.yaml.
  const path = join(runDir(runId), "questions.yaml");
  const doc = parseYaml(readFileSync(path, "utf8"));
  assert.deepEqual(doc.pending.map((q: any) => [q.id, q.answer ?? null]), [
    ["q-1", "teachers"], ["q-2", null], ["q-3", "web"], ["q-4", null], ["q-5", "May"],
  ]);
  // Hand edits: fill q-2 and q-4, and overwrite q-5's draft.
  for (const q of doc.pending) {
    if (q.id === "q-2") q.answer = "playful";
    if (q.id === "q-4") q.answer = "blue only";
    if (q.id === "q-5") q.answer = "June";
  }
  writeFileSync(path, stringifyYaml(doc));

  await submitStaged({ run_id: runId });
  assert.equal(d.dispatches, 2, "one dispatch for the whole set");
  assert.deepEqual(envAnswers(seen.envelope), [
    ["audience", "teachers"], ["tone", "playful"], ["platform", "web"], ["branding", "blue only"], ["launch", "June"],
  ]);
  const q5 = readRunRecord(runId).questions.find((q) => q.id === "q-5")!;
  assert.deepEqual(q5.answer_log!.map((e) => [e.answer, e.actor]), [["May", "human"], ["June", "file"]]);
});

test("AC3: a required question with no answer gives VALIDATION_FAILED naming it, and nothing changes", async () => {
  const { d } = surveyDriver();
  const runId = await startForkedRun(d);
  stageAnswer({ run_id: runId, question_id: "q-1", channel: "human", answer: "teachers" });
  stageAnswers({ run_id: runId, channel: "human", answers: [
    { question_id: "q-2", answer: "formal" },
    { question_id: "q-4", answer: "none" },
  ] });
  const runYaml = join(runDir(runId), "run.yaml");
  const questionsYaml = join(runDir(runId), "questions.yaml");
  const before = [readFileSync(runYaml, "utf8"), readFileSync(questionsYaml, "utf8")];

  await assert.rejects(
    submitStaged({ run_id: runId }),
    (e: unknown) => e instanceof MinervaError && e.code === "VALIDATION_FAILED" && /q-3/.test(e.message) && /q-5/.test(e.message),
  );
  assert.deepEqual([readFileSync(runYaml, "utf8"), readFileSync(questionsYaml, "utf8")], before);
  assert.equal(d.dispatches, 1, "no dispatch for a rejected submit");
});

test("AC4: a driver that throws on submit leaves all 5 pending with drafts intact; a second submit succeeds", async () => {
  const { d, seen } = surveyDriver([() => { throw new Error("injected dispatch failure"); }]);
  const runId = await startForkedRun(d);
  const answers = ["teachers", "formal", "web", "none", "May"];
  stageAnswers({ run_id: runId, channel: "human", answers: answers.map((answer, i) => ({ question_id: `q-${i + 1}`, answer })) });

  await assert.rejects(submitStaged({ run_id: runId }), /injected dispatch failure/);
  let record = readRunRecord(runId);
  assert.equal(record.status, "waiting_on_human");
  assert.deepEqual(record.questions.map((q) => [q.id, q.status, q.draft?.answer, q.answer]), answers.map((a, i) => [
    `q-${i + 1}`, "pending", a, undefined,
  ]));

  await submitStaged({ run_id: runId });
  assert.equal(d.dispatches, 3);
  assert.deepEqual(envAnswers(seen.envelope).map((p: any) => p[1]), answers);
  record = readRunRecord(runId);
  assert.deepEqual(statusById(runId), {
    "q-1": "answered", "q-2": "answered", "q-3": "answered", "q-4": "answered", "q-5": "answered", "q-6": "pending",
  });
});

test("AC5: submitAnswers with 5 answers for the open set resumes once", async () => {
  const { d, seen } = surveyDriver();
  const runId = await startForkedRun(d);
  const answers = ["teachers", "formal", "web", "none", "May"];
  const result = await submitAnswers({
    run_id: runId, channel: "human",
    answers: answers.map((answer, i) => ({ question_id: `q-${i + 1}`, answer })),
  });
  assert.deepEqual(result, { result: {} });
  assert.equal(d.dispatches, 2, "one resume for five answers");
  assert.deepEqual(envAnswers(seen.envelope).map((p: any) => p[1]), answers);
});

test("submitAnswers with part of the set stages it and reports what is missing, without driving", async () => {
  const { d } = surveyDriver();
  const runId = await startForkedRun(d);
  const result = (await submitAnswers({
    run_id: runId, channel: "human",
    answers: [{ question_id: "q-1", answer: "teachers" }, { question_id: "q-2", answer: "formal" }],
  })) as { result: { missing_required?: string[] } };
  assert.deepEqual(result.result.missing_required, ["q-3", "q-4", "q-5"]);
  assert.equal(d.dispatches, 1);
  assert.deepEqual(readRunRecord(runId).questions.map((q) => [q.status, q.draft?.answer]), [
    ["pending", "teachers"], ["pending", "formal"], ["pending", undefined], ["pending", undefined], ["pending", undefined],
  ]);
});

test("submitAnswers with several answers, one outside the open set, is rejected and changes nothing", async () => {
  const { d } = surveyDriver();
  const runId = await startForkedRun(d);
  const before = readFileSync(join(runDir(runId), "run.yaml"), "utf8");
  await assert.rejects(
    submitAnswers({ run_id: runId, channel: "human", answers: [
      { question_id: "q-1", answer: "teachers" }, { question_id: "q-9", answer: "nope" },
    ] }),
    (e: unknown) => e instanceof MinervaError && e.code === "VALIDATION_FAILED" && /q-9/.test(e.message),
  );
  assert.equal(readFileSync(join(runDir(runId), "run.yaml"), "utf8"), before);
  assert.equal(d.dispatches, 1);
  assert.equal(existsSync(join(runDir(runId), "questions.yaml")), false);
});

async function startWithDefaults(d: Driver, rules: { qid: string; answer: string }[]): Promise<string> {
  const prev = __setDriverForTest(d);
  savedDriver = savedDriver ?? prev;
  const { run_id } = (await startRun({
    idea: "a five-question survey",
    defaults: { mode: "auto", free_text_default: null, answers: rules },
  })) as { run_id: string };
  return run_id;
}

test("autoAnswerLoop stages defaults as drafts and submits once when that completes the set", async () => {
  const { d, seen } = surveyDriver();
  const answers = ["teachers", "formal", "web", "none", "May"];
  const runId = await startWithDefaults(d, SURVEY.map((q, i) => ({ qid: q.qid, answer: answers[i]! })));
  assert.equal(d.dispatches, 2, "the defaulted set is submitted with one dispatch");
  assert.deepEqual(envAnswers(seen.envelope).map((p: any) => p[1]), answers);
  const record = readRunRecord(runId);
  for (const q of record.questions.slice(0, 5)) {
    assert.equal(q.status, "answered");
    assert.deepEqual(q.answer_log!.map((e) => e.actor), ["defaults"]);
  }
});

test("autoAnswerLoop parks with the human questions pending when defaults leave the set incomplete", async () => {
  const { d } = surveyDriver();
  const runId = await startWithDefaults(d, [
    { qid: "audience", answer: "teachers" },
    { qid: "platform", answer: "web" },
    { qid: "launch", answer: "May" },
  ]);
  assert.equal(d.dispatches, 1, "an incomplete set is not submitted");
  const record = readRunRecord(runId);
  assert.equal(record.status, "waiting_on_human");
  assert.deepEqual(record.questions.map((q) => [q.id, q.status, q.draft?.answer, q.draft?.actor]), [
    ["q-1", "pending", "teachers", "defaults"],
    ["q-2", "pending", undefined, undefined],
    ["q-3", "pending", "web", "defaults"],
    ["q-4", "pending", undefined, undefined],
    ["q-5", "pending", "May", "defaults"],
  ]);
  // A human completes the set; one submit carries the defaults and the human answers.
  stageAnswers({ run_id: runId, channel: "human", answers: [
    { question_id: "q-2", answer: "formal" }, { question_id: "q-4", answer: "none" },
  ] });
  await submitStaged({ run_id: runId });
  assert.equal(d.dispatches, 2);
});
