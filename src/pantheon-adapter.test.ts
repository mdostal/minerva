// pantheon-adapter.test.ts -- PANT-705. Hermetic: a fake core-api (fetch for the plugin lookup, a
// FeedClient for the question ticket) and the real ForkedHiveDriver envelope code with only its
// live CLI calls (dispatchFresh, classify) replaced, as in submit-staged-set.test.ts.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { startRun, __setDriverForTest } from "./kickoff-engine.ts";
import { MinervaError } from "./errors.ts";
import { readRunRecord, type Question } from "./run-manager.ts";
import { defaultParkDir, parkRun } from "./park.ts";
import { createSeedRepo } from "./test-cli.ts";
import { ForkedHiveDriver, type Driver, type DriverResult } from "./driver.ts";
import type { FeedClient, FeedQuestionState, RaiseQuestionsBody } from "./hive-feed-bridge.ts";
import {
  ADAPTER_VAR,
  PLAN_RAISED_BY,
  PLAN_RUNNER,
  pantheonAdapterStatus,
  planFeedQid,
  raiseParkedQuestions,
  resumeFromFeed,
  toPlanFeedQuestion,
  toRunAnswer,
} from "./pantheon-adapter.ts";

const TICKET = "PANT-9705";
let minervaHome: string;
let seedRepo: string;
let savedDriver: Driver | undefined;
let previousSeedRepo: string | undefined;

before(() => {
  minervaHome = mkdtempSync(join(tmpdir(), "minerva-home-pantheon-adapter-"));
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

// --- Enablement --------------------------------------------------------------------------------

function fakeFetch(status: number, body: unknown = {}) {
  const calls: string[] = [];
  const impl = async (url: string) => {
    calls.push(url);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
  };
  return { calls, impl };
}
const noHeaders = async () => ({});
const API = { PANTHEON_API_URL: "http://core-api.test:3012/" };

test("enablement: no core-api URL leaves Minerva standalone without a lookup", async () => {
  const f = fakeFetch(200, { enabled: true });
  const s = await pantheonAdapterStatus({ env: {}, fetchImpl: f.impl, headers: noHeaders });
  assert.equal(s.enabled, false);
  assert.match(s.reason, /standalone/);
  assert.equal(f.calls.length, 0);
});

test("enablement: follows the plugin registry's enabled flag", async () => {
  const on = fakeFetch(200, { id: "minerva", enabled: true });
  assert.equal((await pantheonAdapterStatus({ env: API, fetchImpl: on.impl, headers: noHeaders })).enabled, true);
  assert.deepEqual(on.calls, ["http://core-api.test:3012/api/plugins/minerva"]);

  const off = fakeFetch(200, { id: "minerva", enabled: false });
  assert.equal((await pantheonAdapterStatus({ env: API, fetchImpl: off.impl, headers: noHeaders })).enabled, false);

  const missing = await pantheonAdapterStatus({ env: API, fetchImpl: fakeFetch(404).impl, headers: noHeaders });
  assert.equal(missing.enabled, false);
  assert.match(missing.reason, /no "minerva" plugin/);

  const broken = await pantheonAdapterStatus({ env: API, fetchImpl: fakeFetch(500).impl, headers: noHeaders });
  assert.equal(broken.enabled, false);
  assert.match(broken.reason, /HTTP 500/);

  const down = await pantheonAdapterStatus({
    env: API, headers: noHeaders, fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  });
  assert.equal(down.enabled, false);
  assert.match(down.reason, /ECONNREFUSED/);
});

test("enablement: MINERVA_PANTHEON_ADAPTER overrides the lookup, junk values stay off", async () => {
  const f = fakeFetch(200, { enabled: true });
  assert.equal((await pantheonAdapterStatus({ env: { ...API, [ADAPTER_VAR]: "off" }, fetchImpl: f.impl, headers: noHeaders })).enabled, false);
  assert.equal((await pantheonAdapterStatus({ env: { ...API, [ADAPTER_VAR]: "ON" }, fetchImpl: fakeFetch(404).impl, headers: noHeaders })).enabled, true);
  assert.equal((await pantheonAdapterStatus({ env: { ...API, [ADAPTER_VAR]: "yes" }, fetchImpl: f.impl, headers: noHeaders })).enabled, false);
  assert.equal(f.calls.length, 0);
});

// --- Mapping -----------------------------------------------------------------------------------

const RUN = "11111111-2222-4333-8444-555555555555";
const question = (over: Partial<Question>): Question => ({
  id: "q-1", text: "Which database?", suggested_channel: "human", confidence: 0.4, reason: "scripted",
  channel: "human", status: "pending", ...over,
} as Question);

test("toPlanFeedQuestion: run-scoped qid, kind and options carried, defaults to free-text", () => {
  const single = toPlanFeedQuestion(RUN, question({ kind: "single-select", options: ["postgres", "sqlite"] }));
  assert.equal(single.qid, `${RUN}/q-1`);
  assert.equal(single.qid, planFeedQid(RUN, "q-1"));
  assert.equal(single.kind, "single-select");
  assert.deepEqual(single.options, ["postgres", "sqlite"]);
  assert.match(single.context!, new RegExp(RUN));

  const plain = toPlanFeedQuestion(RUN, question({ id: "q-2", required: false }));
  assert.equal(plain.kind, "free-text");
  assert.equal("options" in plain, false);
  assert.match(plain.context!, /Optional/);
});

test("toRunAnswer: multi-select takes a JSON array or one label; others pass text through", () => {
  const multi = question({ kind: "multi-select", options: ["a", "b"] });
  assert.deepEqual(toRunAnswer(multi, '["a","b"]'), ["a", "b"]);
  assert.deepEqual(toRunAnswer(multi, "a"), ["a"]);
  assert.equal(toRunAnswer(question({}), '["a"]'), '["a"]');
});

test("raiseParkedQuestions: raises only pending questions on the run's own ticket", async () => {
  const bodies: RaiseQuestionsBody[] = [];
  const client = {
    raiseQuestions: async (b: RaiseQuestionsBody) => { bodies.push(b); return { ticket_id: b.ticket_id, qids: b.questions.map((q) => q.qid) }; },
    questionState: async () => null,
  } satisfies FeedClient;
  const out = await raiseParkedQuestions({
    ticketId: TICKET, runId: RUN, client,
    questions: [question({}), question({ id: "q-2", status: "answered" })],
  });
  assert.deepEqual(out, { ticket_id: TICKET, qids: [`${RUN}/q-1`] });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]!.ticket_id, TICKET);
  assert.equal(bodies[0]!.raised_by, PLAN_RAISED_BY);
  assert.deepEqual(bodies[0]!.run_ref, { runner: PLAN_RUNNER, run_id: RUN });

  await assert.rejects(
    raiseParkedQuestions({ ticketId: TICKET, runId: RUN, client, questions: [question({ status: "answered" })] }),
    (e: unknown) => e instanceof MinervaError && e.code === "VALIDATION_FAILED",
  );
  assert.equal(bodies.length, 1);
});

// --- Resume ------------------------------------------------------------------------------------

interface Spec { qid: string; text: string; required: boolean }
const envelopePath = (cwd: string, id: string) => join(cwd, ".pHive", "questions", `plan-${id}.yaml`);

function writeEnvelope(cwd: string, id: string, questions: Spec[]): void {
  mkdirSync(join(cwd, ".pHive", "questions"), { recursive: true });
  writeFileSync(envelopePath(cwd, id), stringifyYaml({
    id, skill: "plan", phase: "survey", status: "pending",
    provenance: { raised_by: "plan", raised_at: "2026-12-11T00:00:00Z" },
    deadline: "2026-12-12T00:00:00Z", renewal_count: 0,
    questions: questions.map((q) => ({ ...q, kind: "free-text", options: null, answer: null })),
  }));
}

const SURVEY: Spec[] = [
  { qid: "audience", text: "Who is the audience?", required: true },
  { qid: "tone", text: "Any tone preference?", required: true },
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

// Turn 1 parks the survey; the resume turn captures the answered envelope and writes the epic.
function surveyDriver() {
  const seen: { envelope?: any } = {};
  const d = new ScriptedForkedDriver([
    (cwd) => writeEnvelope(cwd, "env-1", SURVEY),
    (cwd) => {
      seen.envelope = parseYaml(readFileSync(envelopePath(cwd, "env-1"), "utf8"));
      rmSync(envelopePath(cwd, "env-1"));
      mkdirSync(join(cwd, ".pHive", "epics", "survey"), { recursive: true });
      writeFileSync(join(cwd, ".pHive", "epics", "survey", "epic.yaml"), "name: survey\ntitle: Survey\n");
    },
  ]);
  return { d, seen };
}

async function startParkedRun(d: Driver): Promise<string> {
  const prev = __setDriverForTest(d);
  savedDriver = savedDriver ?? prev;
  const { run_id } = (await startRun({ idea: "a two-question survey", defaults: { mode: "off" } })) as { run_id: string };
  return run_id;
}

// A fake question ticket: what raiseQuestions recorded, plus answers/submit set by the test.
function fakeTicket() {
  let state: FeedQuestionState | null = null;
  const client = {
    async raiseQuestions(b: RaiseQuestionsBody) {
      state = { ticket_id: b.ticket_id, run_id: b.run_ref.run_id, qids: b.questions.map((q) => q.qid), answers: {}, submitted: false, submitted_at: null };
      return { ticket_id: b.ticket_id, qids: state.qids };
    },
    async questionState(ticketId: string, runner: string) {
      assert.equal(runner, PLAN_RUNNER);
      return state && state.ticket_id === ticketId ? state : null;
    },
  } satisfies FeedClient;
  const submit = (answers: Record<string, string>) => {
    state = { ...state!, answers, submitted: true, submitted_at: "2026-12-11T01:00:00Z" };
  };
  return { client, submit };
}

test("resumeFromFeed: nothing raised on the ticket means plan fresh", async () => {
  const { client } = fakeTicket();
  assert.deepEqual(await resumeFromFeed({ ticketId: TICKET, client }), { action: "none" });
});

test("resumeFromFeed: an unpushed park raised on its ticket waits, then resumes in place once on submit", async () => {
  const { d, seen } = surveyDriver();
  const runId = await startParkedRun(d);
  assert.equal(readRunRecord(runId).status, "waiting_on_human");
  parkRun({ run_id: runId, push: false });
  assert.equal(readRunRecord(runId).park?.pushed, false);

  const { client, submit } = fakeTicket();
  const raised = await raiseParkedQuestions({ ticketId: TICKET, runId, questions: readRunRecord(runId).questions, client });
  const ids = readRunRecord(runId).questions.filter((q) => q.status === "pending").map((q) => q.id);
  assert.deepEqual(raised.qids, ids.map((id) => planFeedQid(runId, id)));

  assert.deepEqual(await resumeFromFeed({ ticketId: TICKET, client }), { action: "waiting", run_id: runId, qids: raised.qids });
  assert.equal(d.dispatches, 1, "waiting drives nothing");

  submit({ [raised.qids[0]!]: "teachers", [raised.qids[1]!]: "formal" });
  const out = await resumeFromFeed({ ticketId: TICKET, client });
  assert.equal(out.action, "resumed");
  assert.equal(d.dispatches, 2, "one resume");
  assert.deepEqual(seen.envelope.questions.map((q: any) => [q.qid, q.answer]), [["audience", "teachers"], ["tone", "formal"]]);
  const record = readRunRecord(runId);
  assert.equal(record.status, "complete");
  assert.equal(record.park, undefined);
  assert.equal(out.action === "resumed" && out.status, record.status);

  // A redispatch after the resume (this or another process) does not drive the run again.
  assert.deepEqual(await resumeFromFeed({ ticketId: TICKET, client }), { action: "already_resumed", run_id: runId, status: record.status });
  assert.equal(d.dispatches, 2);
});

test("resumeFromFeed: a run this host does not have and no bundle is a NOT_FOUND naming the run", async () => {
  const { client } = fakeTicket();
  const missing = "99999999-8888-4777-8666-555555555555";
  await client.raiseQuestions({ ticket_id: TICKET, raised_by: PLAN_RAISED_BY, questions: [], run_ref: { runner: PLAN_RUNNER, run_id: missing } });
  await assert.rejects(
    resumeFromFeed({ ticketId: TICKET, client }),
    (e: unknown) => e instanceof MinervaError && e.code === "NOT_FOUND" && e.message.includes(missing),
  );
});

test("resumeFromFeed: a ticket naming a non-UUID run is refused", async () => {
  const { client } = fakeTicket();
  await client.raiseQuestions({ ticket_id: TICKET, raised_by: PLAN_RAISED_BY, questions: [], run_ref: { runner: PLAN_RUNNER, run_id: "../etc" } });
  await assert.rejects(resumeFromFeed({ ticketId: TICKET, client }), (e: unknown) => e instanceof MinervaError && e.code === "VALIDATION_FAILED");
});

// The acceptance path: park on one instance (pushed bundle), submit on the ticket, and a DIFFERENT
// process with its own MINERVA_HOME resumes the run from the ticket plus the bundle and completes.
test("resumeFromFeed: a pushed park resumes from the ticket in another process and MINERVA_HOME", async () => {
  const root = mkdtempSync(join(tmpdir(), "minerva-pantheon-adapter-xhost-"));
  const seed = createSeedRepo();
  const previousHome = process.env.MINERVA_HOME;
  const prev = __setDriverForTest({
    async runTurn() {
      return {
        session_id: "first-session",
        raw_result: JSON.stringify({ question: "Which storage engine?", suggested_channel: "human", confidence: 0.2, reason: "design choice" }),
      };
    },
  });
  try {
    const remote = join(root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    execFileSync("git", ["-C", seed, "remote", "add", "origin", remote]);
    execFileSync("git", ["-C", seed, "push", "-q", "origin", "dev"]);
    process.env.MINERVA_HOME = join(root, "parking-home");
    const { run_id } = (await startRun({ idea: "plan a notebook", target_repo: seed, defaults: { mode: "off" } })) as { run_id: string };
    const parked = parkRun({ run_id });
    assert.equal(readRunRecord(run_id).park?.pushed, true);

    const { client, submit } = fakeTicket();
    const raised = await raiseParkedQuestions({ ticketId: TICKET, runId: run_id, questions: readRunRecord(run_id).questions, client });
    assert.deepEqual(raised.qids, [planFeedQid(run_id, "q-1")]);
    submit({ [raised.qids[0]!]: "SQLite" });
    const state = await client.questionState(TICKET, PLAN_RUNNER);

    const home = join(root, "resuming-home");
    cpSync(parked.bundle_path, defaultParkDir(run_id).replace(process.env.MINERVA_HOME!, home), { recursive: true });
    const child = `
      import assert from "node:assert/strict";
      import { mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { __setDriverForTest } from "./src/kickoff-engine.ts";
      import { resumeFromFeed } from "./src/pantheon-adapter.ts";
      const [ticket, stateJson] = process.argv.slice(1);
      const prompts = [];
      __setDriverForTest({
        async runTurn(input) {
          prompts.push(input.prompt);
          const epic = join(input.cwd, ".pHive", "epics", "notebook");
          mkdirSync(epic, { recursive: true });
          writeFileSync(join(epic, "epic.yaml"), "id: notebook\\ntitle: Notebook\\n");
          return { session_id: "continued", raw_result: "done" };
        },
      });
      const client = {
        async raiseQuestions() { throw new Error("a resume must not raise"); },
        async questionState() { return JSON.parse(stateJson); },
      };
      const out = await resumeFromFeed({ ticketId: ticket, client });
      assert.equal(prompts.length, 1);
      assert.match(prompts[0], /SQLite/);
      console.log(JSON.stringify({ ...out, pid: process.pid }));
    `;
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", child, TICKET, JSON.stringify(state)], {
      encoding: "utf8", timeout: 60_000, env: { ...process.env, MINERVA_HOME: home },
    });
    const result = JSON.parse(output.trim().split("\n").at(-1)!);
    assert.notEqual(result.pid, process.pid);
    assert.deepEqual({ ...result, pid: undefined }, { action: "resumed", run_id, status: "complete", answered: ["q-1"], pid: undefined });
    process.env.MINERVA_HOME = home;
    assert.equal(readRunRecord(run_id).status, "complete");
  } finally {
    __setDriverForTest(prev);
    if (previousHome === undefined) delete process.env.MINERVA_HOME;
    else process.env.MINERVA_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
    rmSync(seed, { recursive: true, force: true });
  }
});
