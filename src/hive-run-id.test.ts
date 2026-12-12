// hive-run-id.test.ts — PANT-2120: a forked run re-dispatches its ORIGINAL skill prompt after every
// closed envelope set, so the skill restarts from step 1 each time. Every invocation of one run
// must carry the same HIVE_RUN_ID (the Minerva run id), so the skill can skip phases this run
// already finished instead of asking them again. Driven through the real kickoff engine and
// ForkedHiveDriver, with only the live skill spawn and classify replaced.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringify as stringifyYaml } from "yaml";
import { startRun, submitAnswers, __setDriverForTest } from "./kickoff-engine.ts";
import { readRunRecord } from "./run-manager.ts";
import { createSeedRepo } from "./test-cli.ts";
import { ForkedHiveDriver, skillTurnEnv, type Driver, type RuntimeRoute } from "./driver.ts";

let minervaHome: string;
let seedRepo: string;
let savedDriver: Driver | undefined;
let previousSeedRepo: string | undefined;

before(() => {
  minervaHome = mkdtempSync(join(tmpdir(), "minerva-home-hive-run-id-"));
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

function envelopePath(cwd: string, id: string): string {
  return join(cwd, ".pHive", "questions", `kickoff-${id}.yaml`);
}

function writeEnvelope(cwd: string, id: string, qid: string): void {
  mkdirSync(join(cwd, ".pHive", "questions"), { recursive: true });
  writeFileSync(
    envelopePath(cwd, id),
    stringifyYaml({
      id,
      skill: "kickoff",
      phase: id,
      status: "pending",
      provenance: { raised_by: "kickoff", raised_at: "2026-12-12T00:00:00Z" },
      deadline: "2026-12-13T00:00:00Z",
      renewal_count: 0,
      questions: [{ qid, text: `${qid}?`, required: true, kind: "free-text", options: null, answer: null }],
    }),
  );
}

// The real ForkedHiveDriver with invokeSkill (the live spawn) replaced: it records the run id the
// skill would receive as HIVE_RUN_ID, then plays the next scripted skill turn.
class RecordingForkedDriver extends ForkedHiveDriver {
  runIds: (string | undefined)[] = [];
  constructor(private readonly turns: ((cwd: string) => void)[]) {
    super();
  }
  override async invokeSkill(cwd: string, _skillPrompt: string, runId?: string): Promise<RuntimeRoute> {
    this.runIds.push(runId);
    const turn = this.turns[this.runIds.length - 1];
    if (!turn) throw new Error(`unexpected skill invocation #${this.runIds.length}`);
    turn(cwd);
    return { cli: "claude", model: "scripted" } as RuntimeRoute;
  }
  protected override async classify() {
    return { suggested_channel: "human" as const, confidence: 0.4, reason: "scripted" };
  }
}

test("skillTurnEnv sets HIVE_RUN_ID only when the run is known", () => {
  assert.deepEqual(skillTurnEnv("run-1"), { HIVE_HEADLESS: "1", HIVE_RUN_ID: "run-1" });
  assert.deepEqual(skillTurnEnv(), { HIVE_HEADLESS: "1" });
});

test("every re-dispatch of one forked run carries that run's id; a new run gets its own", async () => {
  const d = new RecordingForkedDriver([
    (cwd) => writeEnvelope(cwd, "1a", "metrics"),
    (cwd) => {
      rmSync(envelopePath(cwd, "1a"));
      writeEnvelope(cwd, "1b", "stack");
    },
    (cwd) => rmSync(envelopePath(cwd, "1b")),
  ]);
  const prev = __setDriverForTest(d);
  savedDriver = savedDriver ?? prev;

  const { run_id: runId } = (await startRun({ idea: "kickoff loop", defaults: { mode: "off" } })) as { run_id: string };
  await submitAnswers({ run_id: runId, channel: "human", answers: [{ question_id: "q-1", answer: "on" }] });
  await submitAnswers({ run_id: runId, channel: "human", answers: [{ question_id: "q-2", answer: "ts" }] });

  assert.equal(d.runIds.length, 3, "start plus one re-dispatch per closed set");
  assert.deepEqual(d.runIds, [runId, runId, runId], "the same HIVE_RUN_ID on every invocation of the run");
  assert.notEqual(readRunRecord(runId).status, "waiting_on_human");

  const other = new RecordingForkedDriver([(cwd) => writeEnvelope(cwd, "1a", "metrics")]);
  __setDriverForTest(other);
  const { run_id: otherRunId } = (await startRun({ idea: "a real re-kickoff", defaults: { mode: "off" } })) as { run_id: string };
  assert.notEqual(otherRunId, runId);
  assert.deepEqual(other.runIds, [otherRunId], "a new run never reuses an earlier run's id");
});
