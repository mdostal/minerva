// docs-contract.test.ts -- PANT-907.
//
// mkdocs_docs/abi-reference.md is the contract agents read before driving Minerva. It drifted from
// the code once (a submitAnswers example that failed validation, methods listed that
// `capabilities` never returned), so this pins the two against each other: every method
// registered in dispatch.ts has a `## \`method\`` section in the reference and vice versa, and the
// documented submitAnswers example passes the handler's own answer validation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registeredMethods } from "./dispatch.ts";
import { isAnswerArray, startRun, stageAnswers, submitStaged, __setDriverForTest } from "./kickoff-engine.ts";
import { parseAnswersFile } from "./answers-file.ts";
import { readRunRecord, runDir } from "./run-manager.ts";
import { createSeedRepo } from "./test-cli.ts";
import type { Driver, DriverResult } from "./driver.ts";

const ABI_REFERENCE = join(dirname(fileURLToPath(import.meta.url)), "..", "mkdocs_docs", "abi-reference.md");
const doc = readFileSync(ABI_REFERENCE, "utf8");
// PANT-995: docs/abi.md is the one-table summary of the same contract; its method table must
// list exactly the registered methods too.
const ABI_SUMMARY = join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "abi.md");
const summary = readFileSync(ABI_SUMMARY, "utf8");

// Method sections are level-2 headings of the form "## `methodName`".
function documentedMethods(): string[] {
  return [...doc.matchAll(/^## `([A-Za-z]+)`\s*$/gm)].map((m) => m[1]!);
}

// The body of one method's section: from its heading up to the next level-2 heading.
function methodSection(method: string): string {
  const start = doc.indexOf(`## \`${method}\``);
  assert.notEqual(start, -1, `abi-reference.md has no section for ${method}`);
  const next = doc.indexOf("\n## ", start + 1);
  return next === -1 ? doc.slice(start) : doc.slice(start, next);
}

// The JSON request inside a section's `echo '<json>' | npx tsx bin/minerva.ts` example.
function exampleRequest(method: string): { method: string; params: Record<string, unknown> } {
  const match = methodSection(method).match(/echo '([\s\S]*?)'\s*(?:\\\s*)?\|\s*npx tsx bin\/minerva\.ts/);
  assert.ok(match, `abi-reference.md's ${method} section has no \`echo '...' | npx tsx bin/minerva.ts\` example`);
  return JSON.parse(match[1]!);
}

test("every dispatch.ts method is documented in abi-reference.md", () => {
  const documented = new Set(documentedMethods());
  const missing = registeredMethods().filter((m) => !documented.has(m));
  assert.deepEqual(missing, [], `methods registered in dispatch.ts but not documented: ${missing.join(", ")}`);
});

test("every method documented in abi-reference.md is registered in dispatch.ts", () => {
  const registered = new Set(registeredMethods());
  const extra = documentedMethods().filter((m) => !registered.has(m));
  assert.deepEqual(extra, [], `methods documented but not registered in dispatch.ts: ${extra.join(", ")}`);
});

// Method rows of docs/abi.md's table: lines of the form "| `methodName` | ...".
function summarizedMethods(): string[] {
  return [...summary.matchAll(/^\| `([A-Za-z]+)` \|/gm)].map((m) => m[1]!);
}

test("docs/abi.md's method table lists exactly the methods registered in dispatch.ts", () => {
  assert.deepEqual([...summarizedMethods()].sort(), [...registeredMethods()].sort());
});

test("the documented submitAnswers example passes isAnswerArray", () => {
  const req = exampleRequest("submitAnswers");
  assert.equal(req.method, "submitAnswers");
  assert.ok(
    isAnswerArray(req.params.answers),
    `documented answers ${JSON.stringify(req.params.answers)} fail isAnswerArray`,
  );
  assert.ok((req.params.answers as unknown[]).length > 0, "documented answers array is empty");
});

// PANT-926: the stage/submit examples run through the real handlers, not a copy of their rules.
// A run is parked on an open set shaped like the examples' (q-1 free text, q-2 the multi-select
// `db-host`, q-3 optional, q-4 required), so each documented result must come back verbatim.

// The ```json blocks of a section, in order.
function jsonBlocks(section: string): unknown[] {
  return [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]!));
}

// From a heading line to the next heading of the same or a higher level.
function headingSection(heading: string): string {
  const start = doc.indexOf(`\n${heading}\n`);
  assert.notEqual(start, -1, `abi-reference.md has no "${heading}" heading`);
  const level = heading.match(/^#+/)![0].length;
  const rest = doc.slice(start + heading.length + 2);
  const next = rest.search(new RegExp(`^#{1,${level}} `, "m"));
  return next === -1 ? rest : rest.slice(0, next);
}

const withRunId = (value: unknown, runId: string): unknown => JSON.parse(JSON.stringify(value).replaceAll("<run_id>", runId));

class FollowUpDriver implements Driver {
  turns = 0;
  async runTurn(): Promise<DriverResult> {
    this.turns++;
    return {
      session_id: "sess-docs",
      raw_result: JSON.stringify({ question: `Follow-up ${this.turns}?`, suggested_channel: "human", confidence: 0.2, reason: "docs" }),
    };
  }
}

test("the documented stageAnswers, answers-file and submitStaged examples run through the real handlers", async () => {
  const home = mkdtempSync(join(tmpdir(), "minerva-home-docs-contract-"));
  const seedRepo = createSeedRepo();
  const previous = { home: process.env.MINERVA_HOME, seed: process.env.MINERVA_SEED_REPO };
  process.env.MINERVA_HOME = home;
  process.env.MINERVA_SEED_REPO = seedRepo;
  const driver = new FollowUpDriver();
  const savedDriver = __setDriverForTest(driver);
  try {
    const { run_id: runId } = (await startRun({ idea: "docs contract", defaults: { mode: "off" } })) as { run_id: string };
    const recordPath = join(runDir(runId), "run.yaml");
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    const base = { ...record.questions[0], channel: "human", status: "pending", set_id: "env-docs" };
    record.questions = [
      { ...base, id: "q-1", qid: "storage", kind: "free-text", options: null, required: true },
      { ...base, id: "q-2", qid: "db-host", kind: "multi-select", options: ["fly", "render", "aws"], required: true },
      { ...base, id: "q-3", qid: "notes", kind: "free-text", options: null, required: false },
      { ...base, id: "q-4", qid: "later", kind: "free-text", options: null, required: true },
    ];
    writeFileSync(recordPath, JSON.stringify(record, null, 2));

    const staging = methodSection("stageAnswers");
    const stageReq = exampleRequest("stageAnswers");
    assert.equal(stageReq.method, "stageAnswers");
    const stageResult = stageAnswers(withRunId(stageReq.params, runId) as Record<string, unknown>);
    assert.deepEqual({ result: stageResult }, withRunId(jsonBlocks(staging).at(-1), runId));

    const fileSection = headingSection("### The answers file");
    const [fileExample, fileResult] = jsonBlocks(fileSection);
    const parsed = parseAnswersFile(JSON.stringify(fileExample));
    const fileStaged = stageAnswers({ run_id: runId, channel: "human", ...parsed });
    assert.deepEqual({ result: fileStaged }, withRunId(fileResult, runId));
    assert.match(fileSection, /minerva answer --run <run_id> --answers-file answers\.json/);

    const submitReq = exampleRequest("submitStaged");
    assert.equal(submitReq.method, "submitStaged");
    const turnsBefore = driver.turns;
    const submitted = await submitStaged(withRunId(submitReq.params, runId) as Record<string, unknown>);
    assert.equal(driver.turns, turnsBefore + 1, "one submit, one driver turn");
    assert.deepEqual({ result: submitted }, withRunId(jsonBlocks(methodSection("submitStaged")).at(-1), runId));
    assert.equal(readRunRecord(runId).questions.find((q) => q.id === "q-4")!.answer, "Postgres later");
  } finally {
    __setDriverForTest(savedDriver);
    if (previous.home === undefined) delete process.env.MINERVA_HOME;
    else process.env.MINERVA_HOME = previous.home;
    if (previous.seed === undefined) delete process.env.MINERVA_SEED_REPO;
    else process.env.MINERVA_SEED_REPO = previous.seed;
    rmSync(home, { recursive: true, force: true });
    rmSync(seedRepo, { recursive: true, force: true });
  }
});

test("the answers-file parser rejects what the reference says it rejects", () => {
  for (const bad of ["not json", "[]", '{"answers":[]}', '{"answers":[{"question_id":"q-1"}]}',
    '{"answers":[{"question_id":"q-1","answer":"x"}],"run_id":"r"}', '{"answers":[{"question_id":"q-1","answer":"x"}],"actor":""}']) {
    assert.throws(() => parseAnswersFile(bad), (e: any) => e.code === "VALIDATION_FAILED", bad);
  }
});

// PANT-2082: no polling, by anyone. The documents an agent or integrator reads before driving
// Minerva must not describe a poll loop, and must not offer the retired `subagent` driver
// (it waited on a timed `claude agents --json` loop).
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_SURFACE_DOCS = [
  "README.md",
  "docs/abi.md",
  "mkdocs_docs/abi-reference.md",
  "mkdocs_docs/mcp-server.md",
  "mkdocs_docs/index.md",
  "mkdocs_docs/configuration.md",
  "mkdocs_docs/architecture.md",
  "mkdocs_docs/integrations.md",
  "src/agent-skills/minerva-plan/SKILL.md",
];

for (const rel of PUBLIC_SURFACE_DOCS) {
  test(`${rel} carries no poll wording`, () => {
    const lines = readFileSync(join(ROOT, rel), "utf8").split("\n");
    const hits = lines.flatMap((line, i) => (/poll/i.test(line) ? [`${rel}:${i + 1}: ${line.trim()}`] : []));
    assert.deepEqual(hits, []);
  });

  test(`${rel} does not offer the retired subagent driver`, () => {
    const lines = readFileSync(join(ROOT, rel), "utf8").split("\n");
    const hits = lines.flatMap((line, i) =>
      /MINERVA_DRIVER=subagent|SubagentDriver|claude --bg/.test(line) ? [`${rel}:${i + 1}: ${line.trim()}`] : [],
    );
    assert.deepEqual(hits, []);
  });
}
