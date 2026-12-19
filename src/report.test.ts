// report.test.ts -- PANT-1261: `minerva report`. Fixture homes cover all-complete, a parked run, a
// stuck run, a missing workspace and an unreadable record; every CLI case snapshots the home before
// and after to prove the command is read-only, and runs with every network primitive disabled and
// Pantheon pointed at an unreachable address.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildReport, formatAge, renderHtml, renderText, type MinervaReport } from "./report.ts";
import { FALSE_PARK_TEXTS } from "../tests/fixtures/pant-2968-false-park-texts.ts";
import { SAFE_DEFAULT_REASON } from "./escalation-classification.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = join(__dirname, "..", "bin", "minerva.ts");
const NO_NETWORK = join(__dirname, "report-no-network.mjs");
const HOUR = 3_600_000;

interface FixtureRun {
  id: string;
  status: string;
  createdHoursAgo: number;
  touchedHoursAgo: number;
  sessionId?: string | null;
  questions?: Record<string, unknown>[];
  workspace?: boolean; // create the workspace dir (default true)
  workspaceBytes?: number;
  transcriptTurns?: number;
  ledger?: boolean;
  driver?: string;
}

// The HTML report is a file you hand to someone, so it must load nothing: no script, no external
// resource. Plain <a href> links to the docs are fine, they only fetch when clicked.
function assertHtmlLoadsNothing(html: string): void {
  assert.doesNotMatch(html, /<script|<iframe|<link[^>]+rel=["']?(stylesheet|preload|prefetch)|@import|\ssrc=["']?https?:|url\(\s*["']?https?:/i);
  const withoutLinks = html.replace(/href="https?:\/\/[^"]*"/g, "");
  assert.doesNotMatch(withoutLinks, /https?:\/\//, "the only http(s) URLs allowed are <a href> links");
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function makeHome(runs: FixtureRun[], extra?: (home: string) => void): string {
  const home = mkdtempSync(join(tmpdir(), "minerva-report-"));
  const now = Date.now();
  for (const run of runs) {
    const dir = join(home, "runs", run.id);
    const workspace = join(dir, "workspace");
    mkdirSync(dir, { recursive: true });
    if (run.workspace !== false) {
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, "file.txt"), "x".repeat(run.workspaceBytes ?? 10));
    }
    const record = {
      run_id: run.id,
      workspace_path: workspace,
      workspace_kind: "worktree",
      state_path: join(workspace, ".pHive"),
      status: run.status,
      created_at: new Date(now - run.createdHoursAgo * HOUR).toISOString(),
      session_id: run.sessionId === undefined ? "sess-1" : run.sessionId,
      questions: run.questions ?? [],
      output: null,
      baseline_epic_ids: [],
      metrics: { turns: 1, escalations: 0, auto_resolutions: 0, driver: run.driver ?? "spawn", lane: "claude:haiku", started_at: "" },
    };
    writeFileSync(join(dir, "run.yaml"), JSON.stringify(record, null, 2));
    for (let i = 0; i < (run.transcriptTurns ?? 0); i++) {
      appendFileSync(join(dir, "transcript.jsonl"), JSON.stringify({ turn: i + 1, prompt: "p", raw_result: "r", session_id: null, ts: "" }) + "\n");
    }
    if (run.ledger) {
      appendFileSync(
        join(home, "cleanup-ledger.jsonl"),
        JSON.stringify({ run_id: run.id, workspace_path: workspace, state_path: "", status: run.status, closed_at: "2026-01-01T00:00:00Z" }) + "\n",
      );
    }
    const t = new Date(now - run.touchedHoursAgo * HOUR);
    for (const p of readdirSync(dir)) utimesSync(join(dir, p), t, t);
    utimesSync(dir, t, t);
  }
  extra?.(home);
  return home;
}

// Every path under the home with its type, size, mtime and content, so any write, move, delete or
// touch shows up as a difference.
function snapshot(root: string): string {
  const out: string[] = [];
  const walk = (p: string) => {
    const st = lstatSync(p);
    const rel = p.slice(root.length) || "/";
    if (st.isDirectory()) {
      out.push(`d ${rel} ${st.mtimeMs}`);
      for (const name of readdirSync(p).sort()) walk(join(p, name));
    } else {
      out.push(`f ${rel} ${st.size} ${st.mtimeMs} ${readFileSync(p, "utf8")}`);
    }
  };
  walk(root);
  return out.join("\n");
}

function runReport(home: string, args: string[]): { stdout: string; stderr: string; status: number | null } {
  const res = spawnSync("npx", ["tsx", "--import", NO_NETWORK, BIN, "report", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      MINERVA_HOME: home,
      // Unreachable on purpose: the report must not need any of these.
      PANTHEON_API_URL: "http://127.0.0.1:9",
      PANTHEON_CORE_API_URL: "http://127.0.0.1:9",
      CONSUS_URL: "http://127.0.0.1:9",
    },
  });
  return { stdout: res.stdout, stderr: res.stderr, status: res.status };
}

function withHome<T>(home: string, fn: () => T): T {
  const prev = process.env.MINERVA_HOME;
  process.env.MINERVA_HOME = home;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.MINERVA_HOME;
    else process.env.MINERVA_HOME = prev;
  }
}

const PARKED_Q = { id: "q-1", text: "Which database should the plan target?", suggested_channel: "human", confidence: 0.4, reason: "", channel: "human", status: "pending" };

test("all-complete home: counts by status, nothing needs attention", () => {
  const home = makeHome([
    { id: uuid(1), status: "complete", createdHoursAgo: 48, touchedHoursAgo: 47, ledger: true },
    { id: uuid(2), status: "complete", createdHoursAgo: 24, touchedHoursAgo: 23, ledger: true },
  ]);
  try {
    const r = withHome(home, () => buildReport());
    assert.equal(r.runs.total, 2);
    assert.equal(r.runs.by_status.complete, 2);
    assert.deepEqual(r.parked, []);
    assert.deepEqual(r.stuck, []);
    assert.equal(r.attention.unanswered_questions, 0);
    assert.equal(r.disk.ledger_entries, 2);
    // AD-4: Minerva signalled cleanup and nothing deleted the workspace -- visible, not surprising.
    assert.equal(r.disk.ledger_unconsumed.length, 2);
    assert.match(renderText(r), /Needs attention\n  - 2 cleanup signal/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a parked run is listed individually with its open question and what would resume it", () => {
  const home = makeHome([
    { id: uuid(3), status: "waiting_on_human", createdHoursAgo: 30, touchedHoursAgo: 29, questions: [PARKED_Q], driver: "forked" },
  ]);
  try {
    const r = withHome(home, () => buildReport());
    assert.equal(r.parked.length, 1);
    const run = r.parked[0]!;
    assert.equal(run.run_id, uuid(3));
    assert.equal(run.driver, "forked");
    assert.equal(run.age_hours, 30);
    assert.deepEqual(run.open_questions.map((q) => q.text), [PARKED_Q.text]);
    assert.equal(run.resume.kind, "answer");
    assert.equal(run.resume.continues_from, "session");
    assert.equal(run.resume.command, `minerva resume --run ${uuid(3)} --question q-1 --answer "<answer>" --channel human`);
    // A parked run is waiting, not stuck, however old.
    assert.equal(run.effective_status, "waiting_on_human");
    assert.equal(r.attention.unanswered_questions, 1);
    const text = renderText(r);
    assert.ok(text.includes(uuid(3)));
    assert.ok(text.includes(PARKED_Q.text));
    assert.ok(text.includes(run.resume.command!));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// PANT-2968: the five texts that parked real runs for months. None of them was parsed as a
// question, so a run parked only on one is a suspect park, listed apart from real ones.
test("runs parked on the five false-park texts are suspect parks, not listed beside a real question", () => {
  const passthrough = (text: string) => ({ id: "q-1", text, suggested_channel: "human", confidence: 0, reason: SAFE_DEFAULT_REASON, channel: "human", status: "pending", extraction: "passthrough" });
  const home = makeHome([
    { id: uuid(20), status: "waiting_on_human", createdHoursAgo: 30, touchedHoursAgo: 29, questions: [{ ...PARKED_Q, extraction: "parsed" }], transcriptTurns: 2 },
    ...FALSE_PARK_TEXTS.map((text, i) => ({ id: uuid(21 + i), status: "waiting_on_human" as const, createdHoursAgo: 2000, touchedHoursAgo: 1900, questions: [passthrough(text)], transcriptTurns: 41 })),
  ]);
  try {
    const r = withHome(home, () => buildReport());
    assert.deepEqual(r.parked.map((run) => run.run_id), [uuid(20)]);
    assert.deepEqual(r.suspect_parks.map((run) => run.run_id).sort(), FALSE_PARK_TEXTS.map((_, i) => uuid(21 + i)));
    assert.equal(r.attention.parked_runs, 1);
    assert.equal(r.attention.suspect_parks, 5);
    for (const run of r.suspect_parks) {
      assert.equal(run.suspect_park, true);
      assert.deepEqual(run.open_questions.map((q) => [q.suspect, q.extraction, q.confidence]), [[true, "passthrough", 0]]);
      assert.equal(run.resume.retract_command, `minerva retract --run ${run.run_id} --question q-1 --reason "<why this is not a question>"`);
    }
    assert.equal(r.parked[0]!.suspect_park, false);
    assert.equal(r.parked[0]!.resume.retract_command, undefined);
    const text = renderText(r);
    const parkedSection = text.slice(text.indexOf("Parked runs (1)"), text.indexOf("Suspect parks (5)"));
    const suspectSection = text.slice(text.indexOf("Suspect parks (5)"), text.indexOf("Stalled runs (0)"));
    assert.ok(parkedSection.includes(PARKED_Q.text));
    for (const t of FALSE_PARK_TEXTS) {
      assert.ok(!parkedSection.includes(t), `"${t}" must not be listed as a real park`);
      assert.ok(suspectSection.includes(t));
    }
    assert.match(text, /5 suspect park\(s\)/);
    const html = renderHtml(r);
    assertHtmlLoadsNothing(html);
    assert.match(html, /id="suspect"/);
    assert.ok(html.includes("minerva retract --run"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a record from before `extraction` existed is suspect when it carries the zero-confidence safe default", () => {
  const legacy = { id: "q-1", text: FALSE_PARK_TEXTS[1], suggested_channel: "human", confidence: 0, reason: SAFE_DEFAULT_REASON, channel: "human", status: "pending" };
  const home = makeHome([{ id: uuid(30), status: "waiting_on_human", createdHoursAgo: 2000, touchedHoursAgo: 1900, questions: [legacy] }]);
  try {
    const r = withHome(home, () => buildReport());
    assert.deepEqual(r.parked, []);
    assert.deepEqual(r.suspect_parks.map((run) => run.run_id), [uuid(30)]);
    assert.equal(r.suspect_parks[0]!.open_questions[0]!.extraction, null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a stalled run is counted and listed with why it stalled, and is neither parked nor unreadable", () => {
  const home = makeHome([{ id: uuid(40), status: "stalled", createdHoursAgo: 50, touchedHoursAgo: 40 }], (h) => {
    const p = join(h, "runs", uuid(40), "run.yaml");
    const record = JSON.parse(readFileSync(p, "utf8"));
    record.stall = { kind: "no-question", at: "2026-08-31T00:00:00.000Z", text: FALSE_PARK_TEXTS[1], reason: "idle status", confidence: 0.9 };
    writeFileSync(p, JSON.stringify(record));
  });
  try {
    const r = withHome(home, () => buildReport());
    assert.equal(r.runs.unreadable.length, 0);
    assert.equal(r.runs.by_status.stalled, 1);
    assert.deepEqual(r.parked, []);
    assert.deepEqual(r.stalled.map((run) => run.run_id), [uuid(40)]);
    assert.equal(r.stalled[0]!.stall?.text, FALSE_PARK_TEXTS[1]);
    assert.equal(r.attention.stalled_runs, 1);
    const text = renderText(r);
    assert.match(text, /Stalled runs \(1\)/);
    assert.ok(text.includes(FALSE_PARK_TEXTS[1]));
    assert.ok(text.includes("abortRun"));
    assert.match(renderHtml(r), /id="stalled"/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a stale in_progress run is reported as stuck with the reason, not as running", () => {
  const home = makeHome([
    { id: uuid(4), status: "in_progress", createdHoursAgo: 100, touchedHoursAgo: 72 },
    { id: uuid(5), status: "in_progress", createdHoursAgo: 1, touchedHoursAgo: 0.1 },
  ]);
  try {
    const r = withHome(home, () => buildReport({ staleHours: 6 }));
    assert.equal(r.runs.by_status.in_progress, 2);
    assert.equal(r.runs.by_effective_status.in_progress, 1);
    assert.equal(r.runs.by_effective_status.stuck, 1);
    assert.deepEqual(r.stuck.map((s) => s.run_id), [uuid(4)]);
    assert.equal(r.stuck[0]!.effective_status, "stuck");
    assert.match(r.stuck[0]!.stuck_reason!, /72h \(threshold 6h\)/);
    assert.equal(r.stuck[0]!.resume.kind, "resume-stuck");
    // The threshold is a knob: at 100h nothing is stuck yet.
    assert.equal(withHome(home, () => buildReport({ staleHours: 100 })).stuck.length, 0);
    assert.match(renderText(r), /Stuck runs \(1\)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a missing workspace and a sessionless open run are surfaced", () => {
  const home = makeHome([
    { id: uuid(6), status: "aborted", createdHoursAgo: 10, touchedHoursAgo: 9, workspace: false, ledger: true },
    { id: uuid(7), status: "waiting_on_human", createdHoursAgo: 5, touchedHoursAgo: 5, sessionId: null, questions: [PARKED_Q] },
    { id: uuid(8), status: "waiting_on_human", createdHoursAgo: 5, touchedHoursAgo: 5, sessionId: null, transcriptTurns: 3, questions: [PARKED_Q] },
    { id: uuid(9), status: "complete", createdHoursAgo: 5, touchedHoursAgo: 5, workspaceBytes: 1000 },
  ]);
  try {
    const r = withHome(home, () => buildReport());
    assert.equal(r.disk.workspaces_missing, 1);
    assert.equal(r.disk.workspaces_on_disk, 3);
    assert.equal(r.disk.workspace_bytes, 1000 + 10 + 10);
    // Ledger entry for a workspace that is already gone counts as consumed.
    assert.equal(r.disk.ledger_unconsumed.length, 0);
    assert.deepEqual(r.disk.terminal_without_ledger, [uuid(9)]);
    assert.deepEqual(r.attention.sessionless_runs, [uuid(7)]);
    const replay = r.parked.find((p) => p.run_id === uuid(8))!;
    assert.equal(replay.resume.continues_from, "replay");
    assert.equal(replay.transcript_turns, 3);
    const dead = r.parked.find((p) => p.run_id === uuid(7))!;
    assert.equal(dead.resume.kind, "none");
    assert.equal(withHome(home, () => buildReport({ skipBytes: true })).disk.workspace_bytes, null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an unreadable record is counted and named, and does not hide other runs", () => {
  const home = makeHome([{ id: uuid(10), status: "complete", createdHoursAgo: 2, touchedHoursAgo: 2 }], (h) => {
    mkdirSync(join(h, "runs", uuid(11)), { recursive: true });
    writeFileSync(join(h, "runs", uuid(11), "run.yaml"), "{ not json");
    appendFileSync(join(h, "cleanup-ledger.jsonl"), "garbage\n");
  });
  try {
    const r = withHome(home, () => buildReport());
    assert.equal(r.runs.total, 1);
    assert.deepEqual(r.runs.unreadable.map((u) => u.run_id), [uuid(11)]);
    assert.equal(r.attention.unreadable_runs, 1);
    assert.equal(r.disk.ledger_malformed_lines, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a missing MINERVA_HOME reports an empty instance and is not created", () => {
  const home = join(mkdtempSync(join(tmpdir(), "minerva-report-")), "absent");
  const r = withHome(home, () => buildReport());
  assert.equal(r.instance.home_exists, false);
  assert.equal(r.runs.total, 0);
  const res = runReport(home, ["--output", "json"]);
  assert.equal(res.status, 0, res.stderr);
  assert.throws(() => lstatSync(home));
  rmSync(dirname(home), { recursive: true, force: true });
});

test("CLI: every output mode completes offline, writes nothing, and JSON carries the human view's facts", () => {
  const home = makeHome([
    { id: uuid(20), status: "waiting_on_human", createdHoursAgo: 30, touchedHoursAgo: 29, questions: [PARKED_Q] },
    { id: uuid(21), status: "in_progress", createdHoursAgo: 50, touchedHoursAgo: 40 },
    { id: uuid(22), status: "complete", createdHoursAgo: 60, touchedHoursAgo: 59, ledger: true },
  ], (h) => {
    mkdirSync(join(h, "runs", uuid(23)), { recursive: true });
    writeFileSync(join(h, "runs", uuid(23), "run.yaml"), "nope");
  });
  try {
    const before = snapshot(home);

    const text = runReport(home, []);
    const json = runReport(home, ["--output", "json"]);
    const html = runReport(home, ["--html"]);
    for (const res of [text, json, html]) {
      assert.equal(res.status, 0, res.stderr);
      assert.doesNotMatch(res.stderr, /NETWORK_ATTEMPT/);
    }

    assert.equal(snapshot(home), before, "minerva report changed something under MINERVA_HOME");

    const r = JSON.parse(json.stdout) as MinervaReport;
    assert.equal(r.parked[0]!.open_questions[0]!.text, PARKED_Q.text);
    assert.deepEqual(r.stuck.map((s) => s.run_id), [uuid(21)]);
    assert.deepEqual(r.runs.unreadable.map((u) => u.run_id), [uuid(23)]);
    // Same facts in the human view.
    for (const fact of [uuid(20), PARKED_Q.text, r.parked[0]!.resume.command!, uuid(21), uuid(23), "stuck 1"]) {
      assert.ok(text.stdout.includes(fact), `text view is missing "${fact}"`);
    }
    assert.match(html.stdout, /^<!doctype html>/);
    assert.ok(html.stdout.includes(uuid(21)));
    assertHtmlLoadsNothing(html.stdout);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI: bad --output and --stale-hours values fail", () => {
  const home = mkdtempSync(join(tmpdir(), "minerva-report-"));
  try {
    assert.notEqual(runReport(home, ["--output", "xml"]).status, 0);
    assert.notEqual(runReport(home, ["--stale-hours", "-1"]).status, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("renderers escape run-supplied text", () => {
  const home = makeHome([
    { id: uuid(30), status: "waiting_on_human", createdHoursAgo: 1, touchedHoursAgo: 1, questions: [{ ...PARKED_Q, text: "<script>alert(1)</script>" }] },
  ]);
  try {
    const html = renderHtml(withHome(home, () => buildReport()));
    assert.ok(!html.includes("<script>alert"));
    assert.ok(html.includes("&lt;script&gt;"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("HTML report: leads with a verdict, puts what needs a person first and explains its terms", () => {
  const home = makeHome([
    { id: uuid(40), status: "waiting_on_human", createdHoursAgo: 30, touchedHoursAgo: 29, questions: [PARKED_Q] },
    { id: uuid(41), status: "in_progress", createdHoursAgo: 50, touchedHoursAgo: 40 },
    { id: uuid(42), status: "complete", createdHoursAgo: 60, touchedHoursAgo: 59 },
  ]);
  try {
    const html = renderHtml(withHome(home, () => buildReport()));
    assertHtmlLoadsNothing(html);
    assert.match(html, /<meta name="viewport"/);
    assert.match(html, /<main id="main">/);
    assert.match(html, /<nav class="sections" aria-label="Report sections">/);
    assert.match(html, /<h2 id="h-verdict">1 run waiting for your answer, 1 stuck<\/h2>/);
    assert.ok(html.indexOf('id="parked"') < html.indexOf('id="instance"'), "parked runs come before instance metadata");
    assert.ok(html.indexOf('id="stuck"') < html.indexOf('id="disk"'));
    assert.match(html, /<th scope="col">State<\/th>/);
    assert.match(html, /prefers-color-scheme:dark/);
    assert.match(html, /prefers-reduced-motion:reduce/);
    // Status is never colour alone: the word is next to the icon.
    assert.match(html, /<svg[^>]*aria-hidden="true"[^>]*>[^]*?<\/svg>Waiting for you/);
    assert.ok(html.includes("click the command to select all of it"));
    assert.ok(html.includes(PARKED_Q.text));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("HTML report: an instance with nothing to do says so and keeps empty states explanatory", () => {
  const home = makeHome([{ id: uuid(50), status: "complete", createdHoursAgo: 5, touchedHoursAgo: 4, ledger: true }]);
  try {
    const html = renderHtml(withHome(home, () => buildReport()));
    assert.match(html, /All clear: nothing needs you/);
    assert.match(html, /Nothing is waiting for an answer\./);
    assert.match(html, /No run looks abandoned\./);
    assert.match(html, /v-ok/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("formatAge: hours under two days, then days", () => {
  assert.equal(formatAge(0.4), "under 1h");
  assert.equal(formatAge(9), "9h");
  assert.equal(formatAge(47.6), "48h");
  assert.equal(formatAge(52), "2d 4h");
  assert.equal(formatAge(72), "3d");
  assert.equal(formatAge(Number.NaN), "unknown");
});
