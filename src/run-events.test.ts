// run-events.test.ts -- the terminal-run event Minerva pushes to core-api (PANT-2086). Runs are
// allocated in-process and driven through the real transition paths (abortRun,
// checkAndMarkComplete, dispatch); core-api is a stubbed fetch. No LLM driver, no network.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allocateRun,
  readRunRecord,
  recordDriverTurn,
  recordHumanEscalations,
  updateRunRecord,
  type Question,
} from "./run-manager.ts";
import { abortRun } from "./cleanup-ledger.ts";
import { checkAndMarkComplete } from "./output-emitter.ts";
import { dispatch } from "./dispatch.ts";
import { __setRunEventFetchForTest, RUN_EVENTS_SWITCH_VAR, settleRunEvents } from "./run-events.ts";

const EPIC = "id: kpi-epic\ntitle: KPI Epic\nstories:\n  - title: \"First story\"\n    id: kpi-1\n";
const ENV_VARS = [
  "MINERVA_HOME",
  "MINERVA_GIT_SIDE_EFFECTS",
  RUN_EVENTS_SWITCH_VAR,
  "MINERVA_PANTHEON_CORE_API_URL",
  "PANTHEON_CORE_API_URL",
  "PANTHEON_API_URL",
] as const;

interface Call {
  url: string;
  headers: Record<string, string>;
  body: any;
}

let scratch: string;
let saved: Map<string, string | undefined>;
let calls: Call[];
let respond: () => Promise<{ ok: boolean; status: number }>;
let prevFetch: ReturnType<typeof __setRunEventFetchForTest>;
let warnings: string[];
let realWarn: typeof console.warn;

before(() => {
  scratch = mkdtempSync(join(tmpdir(), "minerva-run-events-"));
  saved = new Map(ENV_VARS.map((k) => [k, process.env[k]]));
});

after(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  for (const k of ENV_VARS) delete process.env[k];
  process.env.MINERVA_HOME = mkdtempSync(join(scratch, "home-"));
  process.env.MINERVA_GIT_SIDE_EFFECTS = "off";
  process.env[RUN_EVENTS_SWITCH_VAR] = "on";
  process.env.MINERVA_PANTHEON_CORE_API_URL = "http://core-api.test/";
  calls = [];
  respond = async () => ({ ok: true, status: 202 });
  prevFetch = __setRunEventFetchForTest(async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return respond();
  });
  warnings = [];
  realWarn = console.warn;
  console.warn = (msg: string) => void warnings.push(String(msg));
});

afterEach(() => {
  __setRunEventFetchForTest(prevFetch);
  console.warn = realWarn;
});

function newRun(): string {
  return allocateRun("plan a KPI pipeline", undefined).run_id;
}

function writeEpic(runId: string): void {
  const dir = join(readRunRecord(runId).workspace_path, ".pHive", "epics");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "01-kpi-epic.yaml"), EPIC);
}

const question = (id: string): Question => ({
  id, text: `${id}?`, suggested_channel: "human", confidence: 1, reason: "test", channel: "human", status: "pending",
});

test("complete: one POST to the minerva run-events route with the run's KPIs, recorded on the run", async () => {
  const runId = newRun();
  recordDriverTurn(runId, undefined, "claude:sonnet");
  recordDriverTurn(runId);
  updateRunRecord(runId, { questions: [question("q-1"), question("q-2")] });
  recordHumanEscalations(runId);
  writeEpic(runId);

  assert.equal(checkAndMarkComplete(runId), true);
  await settleRunEvents();

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "http://core-api.test/api/gods/minerva/run-events");
  assert.equal(calls[0]!.headers["content-type"], "application/json");
  const record = readRunRecord(runId);
  assert.equal(record.status, "complete");
  assert.deepEqual(calls[0]!.body, {
    schema_version: 1,
    god: "minerva",
    run_id: runId,
    status: "completed",
    duration_ms: record.metrics!.elapsed_ms,
    questions: 2,
    escalations: 2,
    kpis: { turns: 2, escalations: 2, auto_resolutions: 0, time_to_spec_ms: record.metrics!.elapsed_ms },
  });
  assert.equal(record.run_event?.sent, true);
  assert.equal(record.run_event?.http_status, 202);
});

test("abort: one cancelled event; a second abort or a later completion check sends nothing more", async () => {
  const runId = newRun();
  abortRun({ run_id: runId });
  abortRun({ run_id: runId });
  writeEpic(runId);
  assert.equal(checkAndMarkComplete(runId), true);
  await settleRunEvents();

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.body.status, "cancelled");
  assert.equal(calls[0]!.body.run_id, runId);
  assert.equal("time_to_spec_ms" in calls[0]!.body.kpis, false, "an aborted run produced no spec");
  assert.equal(readRunRecord(runId).status, "aborted");
});

test("non-terminal transitions send nothing", async () => {
  const runId = newRun();
  recordDriverTurn(runId);
  updateRunRecord(runId, { status: "waiting_on_human", questions: [question("q-1")] });
  recordHumanEscalations(runId);
  updateRunRecord(runId, { status: "in_progress" });
  assert.equal(checkAndMarkComplete(runId), false, "no epic yet");
  await settleRunEvents();

  assert.equal(calls.length, 0);
  assert.equal(readRunRecord(runId).run_event, undefined);
});

test("through dispatch: the POST has finished before the method returns", async () => {
  const runId = newRun();
  let release!: () => void;
  respond = () => new Promise((resolve) => (release = () => resolve({ ok: true, status: 202 })));
  const pending = dispatch({ method: "abortRun", params: { run_id: runId } });
  let returned = false;
  void pending.then(() => (returned = true));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 1);
  assert.equal(returned, false, "dispatch waits for the in-flight POST");
  release();
  assert.deepEqual(await pending, { result: { result: {} } });
  assert.equal(readRunRecord(runId).run_event?.sent, true);
});

test("an HTTP error is logged and recorded, made once, and leaves the run complete", async () => {
  respond = async () => ({ ok: false, status: 500 });
  const runId = newRun();
  writeEpic(runId);
  assert.equal(checkAndMarkComplete(runId), true);
  await settleRunEvents();

  assert.equal(calls.length, 1, "no retry");
  const record = readRunRecord(runId);
  assert.equal(record.status, "complete");
  assert.equal(record.run_event?.sent, false);
  assert.equal(record.run_event?.http_status, 500);
  assert.match(warnings.join("\n"), /run event for .* not delivered to core-api \(HTTP 500\)/);
});

test("a network failure is logged and recorded, and abortRun still succeeds", async () => {
  respond = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  const runId = newRun();
  assert.deepEqual(await dispatch({ method: "abortRun", params: { run_id: runId } }), { result: { result: {} } });

  assert.equal(calls.length, 1, "no retry");
  const record = readRunRecord(runId);
  assert.equal(record.status, "aborted");
  assert.deepEqual({ sent: record.run_event?.sent, error: record.run_event?.error }, { sent: false, error: "connect ECONNREFUSED" });
  assert.match(warnings.join("\n"), /ECONNREFUSED/);
});

test("no-op without a core-api URL (standalone) or with MINERVA_RUN_EVENTS=off", async () => {
  delete process.env.MINERVA_PANTHEON_CORE_API_URL;
  const standalone = newRun();
  abortRun({ run_id: standalone });

  process.env.MINERVA_PANTHEON_CORE_API_URL = "http://core-api.test";
  process.env[RUN_EVENTS_SWITCH_VAR] = "off";
  const switchedOff = newRun();
  abortRun({ run_id: switchedOff });
  await settleRunEvents();

  assert.equal(calls.length, 0);
  assert.equal(readRunRecord(standalone).run_event, undefined);
  assert.equal(readRunRecord(switchedOff).run_event, undefined);
});
