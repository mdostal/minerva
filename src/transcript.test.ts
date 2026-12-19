// transcript.test.ts — PANT-1930: append-only transcript.jsonl per run. Round-trip, concurrent
// cross-process append (each ABI call is its own process), and crash-safe parse of a torn file.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  appendTranscriptTurn,
  parseTranscript,
  readTranscript,
  transcriptPath,
  type RunRecord,
} from "./run-manager.ts";
import { recordTurn } from "./kickoff-engine.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HARNESS = join(__dirname, "run-record-harness.ts");
const TSX = join(__dirname, "..", "node_modules", ".bin", "tsx");

let minervaHome: string;
let prevHome: string | undefined;

before(() => {
  minervaHome = mkdtempSync(join(tmpdir(), "minerva-home-transcript-"));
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
    workspace_kind: "worktree",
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

function runHarness(args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(TSX, [HARNESS, ...args], {
      env: { ...process.env, MINERVA_HOME: minervaHome },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

test("round-trip: appended turns read back in order with every field intact", () => {
  const runId = seedRun();
  assert.deepEqual(readTranscript(runId), { entries: [], skipped: 0 });

  const a = appendTranscriptTurn(runId, { prompt: "drive: idea", raw_result: '{"q":1}', session_id: "s1", kind: "start" });
  const b = appendTranscriptTurn(runId, {
    prompt: "answer: yes\nwith a newline and \"quotes\"",
    raw_result: "multi\nline\nresult",
    session_id: null,
    kind: "answer",
    question_id: "q-1",
  });
  assert.equal(a.turn, 1);
  assert.equal(b.turn, 2);
  assert.ok(!Number.isNaN(Date.parse(a.ts)));

  const { entries, skipped } = readTranscript(runId);
  assert.equal(skipped, 0);
  assert.deepEqual(entries, [a, b]);
  // One JSON object per line, newline-terminated (append-only JSONL).
  const raw = readFileSync(transcriptPath(runId), "utf8");
  assert.equal(raw.split("\n").filter(Boolean).length, 2);
  assert.ok(raw.endsWith("\n"));
});

test("recordTurn with a TurnLog appends the driver turn to the transcript", async () => {
  const runId = seedRun({ status: "in_progress" });
  const raw = JSON.stringify({
    question: "What is the product strategy?",
    suggested_channel: "human",
    confidence: 0.2,
    reason: "strategic",
    kind: "free-text",
    options: null,
    qid: "strategy",
  });
  await recordTurn(runId, raw, { prompt: "the drive prompt", session_id: "sess-x", kind: "start" });
  const { entries } = readTranscript(runId);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.prompt, "the drive prompt");
  assert.equal(entries[0]!.raw_result, raw);
  assert.equal(entries[0]!.session_id, "sess-x");
  assert.equal(entries[0]!.kind, "start");
});

test("concurrent append: N child processes lose no line and get unique, gapless turn numbers", async () => {
  const runId = seedRun();
  const CHILDREN = 5;
  const ITERATIONS = 20;
  const results = await Promise.all(
    Array.from({ length: CHILDREN }, (_, i) => runHarness(["transcript", runId, `child${i}`, String(ITERATIONS)])),
  );
  for (const r of results) assert.equal(r.code, 0, r.stderr);

  const { entries, skipped } = readTranscript(runId);
  assert.equal(skipped, 0, "no torn or interleaved lines");
  assert.equal(entries.length, CHILDREN * ITERATIONS);
  assert.deepEqual(
    entries.map((e) => e.turn),
    Array.from({ length: CHILDREN * ITERATIONS }, (_, i) => i + 1),
    "turns are 1..N in file order",
  );
  // Each child's own appends stay in its own order.
  for (let c = 0; c < CHILDREN; c++) {
    const mine = entries.filter((e) => e.session_id === `child${c}`).map((e) => e.prompt);
    assert.deepEqual(mine, Array.from({ length: ITERATIONS }, (_, i) => `child${c}-${i + 1}`));
  }
});

test("crash-safe parse: a torn trailing line and garbage lines are skipped and counted, not fatal", () => {
  const good1 = JSON.stringify({ turn: 1, prompt: "p1", raw_result: "r1", session_id: "s", ts: "2026-12-05T00:00:00.000Z" });
  const good2 = JSON.stringify({ turn: 2, prompt: "p2", raw_result: "r2", session_id: null, ts: "2026-12-05T00:00:01.000Z" });
  const text = [
    good1,
    "not json at all",
    JSON.stringify({ turn: "x", prompt: 1 }), // valid JSON, not a transcript entry
    "",
    good2,
    good2.slice(0, 25), // torn mid-write
  ].join("\n");
  const { entries, skipped } = parseTranscript(text);
  assert.deepEqual(entries.map((e) => e.turn), [1, 2]);
  assert.equal(skipped, 3);
  assert.deepEqual(parseTranscript(""), { entries: [], skipped: 0 });
});

test("crash-safe append: after a crash left a torn line, the next append stays on its own line", () => {
  const runId = seedRun();
  appendTranscriptTurn(runId, { prompt: "p1", raw_result: "r1", session_id: "s" });
  // Simulate a writer killed mid-line: partial JSON, no trailing newline.
  appendFileSync(transcriptPath(runId), '{"turn":2,"prompt":"half');
  const next = appendTranscriptTurn(runId, { prompt: "p2", raw_result: "r2", session_id: "s" });
  assert.equal(next.turn, 2, "turn numbering ignores the torn line");

  const { entries, skipped } = readTranscript(runId);
  assert.equal(skipped, 1);
  assert.deepEqual(entries.map((e) => [e.turn, e.prompt]), [[1, "p1"], [2, "p2"]]);
});
