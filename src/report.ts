// report.ts -- `minerva report` (PANT-1261, mdostal/minerva#103): an instance's whole state in one
// command. Minerva keeps all state on disk under MINERVA_HOME with no daemon, which is correct, but
// it meant nobody could see stuck runs or unanswered questions without reading JSON by hand.
//
// Strictly read-only and offline: this module only reads files under MINERVA_HOME (plus the
// workspace paths the run records point at, to stat them). It never writes, moves, deletes, locks
// or creates anything, never spawns a process and never opens a socket. It does not create
// MINERVA_HOME when it is missing.
//
// One gatherer (buildReport) produces the facts; three renderers (JSON, text, HTML) present the
// same object, so the human and machine views can't drift apart.

import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { currentPark } from "./staged-input.ts";
import { minervaHome, parseTranscript, runDir, transcriptPath, type RunRecord, type RunStatus, type Stall } from "./run-manager.ts";
import { isSafeDefaultClassification } from "./escalation-classification.ts";

export const REPORT_FORMAT_VERSION = 1;
export const DEFAULT_STALE_HOURS = 6;

const STATUSES: RunStatus[] = ["in_progress", "waiting_on_human", "stalled", "complete", "aborted"];

export interface ReportOptions {
  // A run claiming `in_progress` whose run directory has not been touched for this long is
  // reported as stuck. Default DEFAULT_STALE_HOURS.
  staleHours?: number;
  // Skip walking workspaces for byte totals (fast on very large homes). Bytes become null.
  skipBytes?: boolean;
  // Clock seam for tests.
  now?: Date;
}

// What would move a run forward. Minerva never advances in the background, so every non-terminal
// run is waiting on exactly one of these.
export interface ResumeHint {
  // "answer": answer the open question(s); "resume-stuck": the driving process is gone, so the
  // run will only move if someone resumes or aborts it; "none": nothing will resume it.
  kind: "answer" | "resume-stuck" | "none";
  // How the next turn would continue: the driver session, a transcript replay, or neither.
  continues_from: "session" | "replay" | "none";
  command: string | null;
  // Suspect parks only (PANT-2968): the command that withdraws the open "question" when it is not
  // one, instead of answering it.
  retract_command?: string;
}

export interface ReportQuestion {
  id: string;
  text: string;
  channel: string;
  required: boolean | null;
  escalated_at: string | null;
  confidence: number | null;
  // "passthrough": the text is a turn's raw output that was never parsed as a question
  // (PANT-2968). Null on records written before the field existed and on envelope questions.
  extraction: "parsed" | "passthrough" | null;
  // True for a passthrough, and for an older record carrying the zero-confidence safe-default
  // classification, which is how a passthrough looked before `extraction` was recorded.
  suspect: boolean;
}

export interface ReportRun {
  run_id: string;
  status: RunStatus;
  // `status` as stored; `effective_status` is what the report concludes. A stale in_progress run is
  // "stuck" here, never "in_progress".
  effective_status: RunStatus | "stuck";
  created_at: string;
  age_hours: number;
  last_touched_at: string;
  idle_hours: number;
  driver: string | null;
  runtime: string | null;
  lane: string | null;
  tool_id: string;
  target_repo: string | null;
  session_present: boolean;
  transcript_turns: number;
  workspace_path: string;
  workspace_on_disk: boolean;
  workspace_bytes: number | null;
  in_cleanup_ledger: boolean;
  park_bundle: string | null;
  open_questions: ReportQuestion[];
  resume: ResumeHint;
  // waiting_on_human with open questions that are ALL suspect (PANT-2968): the run may be parked
  // on text that asks nothing. Listed under suspect_parks, not parked.
  suspect_park: boolean;
  // Why a stalled run is stalled; null for every other status.
  stall: Stall | null;
  // Present only when effective_status is "stuck": why the report concluded that.
  stuck_reason?: string;
}

export interface UnreadableRun {
  run_id: string;
  error: string;
}

export interface LedgerEntryFact {
  run_id: string;
  status: string;
  closed_at: string | null;
  workspace_path: string;
  workspace_on_disk: boolean;
}

export interface MinervaReport {
  report_format: number;
  generated_at: string;
  stale_threshold_hours: number;
  instance: {
    home: string;
    home_exists: boolean;
    host: string;
    cli_version: string | null;
    default_driver: string;
    drivers_used: string[];
    runtimes_used: string[];
    lanes_used: string[];
  };
  runs: {
    total: number;
    by_status: Record<RunStatus, number>;
    // by_status with stale in_progress runs moved to "stuck".
    by_effective_status: Record<RunStatus | "stuck", number>;
    newest_created_at: string | null;
    unreadable: UnreadableRun[];
  };
  // waiting_on_human runs, except suspect parks.
  parked: ReportRun[];
  // waiting_on_human runs whose every open question is suspect (PANT-2968). Kept apart from
  // `parked` so a run parked on "Idle, no new task" is not listed beside a real question.
  suspect_parks: ReportRun[];
  // Runs whose last turn asked nothing and did not finish, or whose question was retracted.
  stalled: ReportRun[];
  stuck: ReportRun[];
  disk: {
    workspaces_on_disk: number;
    workspaces_missing: number;
    workspace_bytes: number | null;
    ledger_entries: number;
    ledger_malformed_lines: number;
    // Minerva never deletes a workspace (AD-4): it records a cleanup ledger entry and leaves the
    // deletion to an external system. These are the entries that system has not acted on yet.
    ledger_unconsumed: LedgerEntryFact[];
    // Terminal runs whose workspace is still on disk but which never got a ledger entry.
    terminal_without_ledger: string[];
  };
  attention: {
    unanswered_questions: number;
    parked_runs: number;
    suspect_parks: number;
    stalled_runs: number;
    stuck_runs: number;
    // Non-terminal runs with no driver session and no transcript to replay: nothing can resume them.
    sessionless_runs: string[];
    unreadable_runs: number;
    unconsumed_cleanup_signals: number;
  };
  // Every run, for callers that want the full table.
  all_runs: ReportRun[];
}

function cliVersion(): string | null {
  try {
    const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const version = (JSON.parse(readFileSync(pkg, "utf8")) as { version?: unknown }).version;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

function mtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

// Total bytes of a directory tree. lstat only, so symlinks are counted as links and never followed
// (a worktree can't drag the whole target repo into its own total). Unreadable entries are skipped.
function treeBytes(root: string): number {
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const path = stack.pop()!;
    let st;
    try {
      st = lstatSync(path);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      let names: string[];
      try {
        names = readdirSync(path);
      } catch {
        continue;
      }
      for (const name of names) stack.push(join(path, name));
    } else {
      total += st.size;
    }
  }
  return total;
}

function hours(ms: number): number {
  return Math.round((ms / 3_600_000) * 10) / 10;
}

function readLedger(home: string): { entries: LedgerEntryFact[]; malformed: number } {
  const path = join(home, "cleanup-ledger.jsonl");
  if (!existsSync(path)) return { entries: [], malformed: 0 };
  const entries: LedgerEntryFact[] = [];
  let malformed = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (typeof obj.run_id !== "string" || typeof obj.workspace_path !== "string") {
        malformed++;
        continue;
      }
      entries.push({
        run_id: obj.run_id,
        status: typeof obj.status === "string" ? obj.status : "unknown",
        closed_at: typeof obj.closed_at === "string" ? obj.closed_at : null,
        workspace_path: obj.workspace_path,
        workspace_on_disk: existsSync(obj.workspace_path),
      });
    } catch {
      malformed++;
    }
  }
  return { entries, malformed };
}

function transcriptTurns(runId: string): number {
  try {
    return parseTranscript(readFileSync(transcriptPath(runId), "utf8")).entries.length;
  } catch {
    return 0;
  }
}

function safeCurrentPark(record: RunRecord): string | null {
  try {
    return currentPark(record)?.bundle_path ?? null;
  } catch {
    return null;
  }
}

function resumeHint(record: RunRecord, effective: ReportRun["effective_status"], turns: number, open: ReportQuestion[], bundle: string | null): ResumeHint {
  const continuesFrom: ResumeHint["continues_from"] = record.session_id ? "session" : turns > 0 ? "replay" : "none";
  if (record.status === "complete" || record.status === "aborted") {
    return { kind: "none", continues_from: continuesFrom, command: null };
  }
  const target = bundle ? `--bundle ${bundle}` : `--run ${record.run_id}`;
  if (record.status === "waiting_on_human" && open.length > 0) {
    if (continuesFrom === "none") return { kind: "none", continues_from: "none", command: null };
    const q = open[0]!;
    const command = open.length === 1
      ? `minerva resume ${target} --question ${q.id} --answer "<answer>" --channel ${q.channel}`
      : `minerva answer --run ${record.run_id} --question <id> --answer "<answer>" (once per question), then minerva submit ${target}`;
    const hint: ResumeHint = { kind: "answer", continues_from: continuesFrom, command };
    if (open.every((o) => o.suspect)) {
      hint.retract_command = `minerva retract --run ${record.run_id} --question ${q.id} --reason "<why this is not a question>"`;
    }
    return hint;
  }
  if (effective === "stuck" || record.status === "waiting_on_human" || record.status === "stalled") {
    // Stuck in_progress, parked with nothing left to answer, or stalled on a turn that asked
    // nothing: no command advances it safely; the honest next step is to inspect and abort.
    return {
      kind: "resume-stuck",
      continues_from: continuesFrom,
      command: `echo '{"method":"abortRun","params":{"run_id":"${record.run_id}"}}' | minerva`,
    };
  }
  return { kind: "none", continues_from: continuesFrom, command: null };
}

export function buildReport(options: ReportOptions = {}): MinervaReport {
  const now = (options.now ?? new Date()).getTime();
  const staleHours = options.staleHours ?? DEFAULT_STALE_HOURS;
  const home = minervaHome();
  const runsRoot = join(home, "runs");
  const ledger = readLedger(home);
  const ledgerByRun = new Set(ledger.entries.map((e) => e.run_id));

  const runs: ReportRun[] = [];
  const unreadable: UnreadableRun[] = [];
  const ids = existsSync(runsRoot) ? readdirSync(runsRoot).sort() : [];
  for (const id of ids) {
    const recordPath = join(runDir(id), "run.yaml");
    if (!existsSync(recordPath)) continue;
    let record: RunRecord;
    try {
      record = JSON.parse(readFileSync(recordPath, "utf8")) as RunRecord;
      if (typeof record?.run_id !== "string" || !STATUSES.includes(record.status)) {
        throw new Error("run.yaml is missing run_id or has an unknown status");
      }
    } catch (e) {
      unreadable.push({ run_id: id, error: e instanceof Error ? e.message : String(e) });
      continue;
    }

    // Last touched: the newest mtime among the record, its transcript and the run dir itself.
    // Every turn appends to the transcript and rewrites run.yaml, so a live run moves these.
    const touched = Math.max(
      ...[recordPath, transcriptPath(id), runDir(id)].map(mtimeMs).filter((m): m is number => m !== null),
    );
    const idleMs = Math.max(0, now - touched);
    const created = Date.parse(record.created_at);
    const turns = transcriptTurns(id);
    const open: ReportQuestion[] = (record.questions ?? [])
      .filter((q) => q.status === "pending")
      .map((q) => ({
        id: q.id,
        text: q.text,
        channel: q.channel,
        required: q.required ?? null,
        escalated_at: q.escalated_at ?? null,
        confidence: typeof q.confidence === "number" ? q.confidence : null,
        extraction: q.extraction ?? null,
        suspect:
          q.extraction === "passthrough" ||
          (q.extraction === undefined && typeof q.confidence === "number" && typeof q.reason === "string" && isSafeDefaultClassification(q)),
      }));
    const stuck = record.status === "in_progress" && idleMs > staleHours * 3_600_000;
    const effective: ReportRun["effective_status"] = stuck ? "stuck" : record.status;
    const onDisk = typeof record.workspace_path === "string" && existsSync(record.workspace_path);
    const bundle = record.status === "waiting_on_human" ? safeCurrentPark(record) : null;

    const run: ReportRun = {
      run_id: record.run_id,
      status: record.status,
      effective_status: effective,
      created_at: record.created_at,
      age_hours: Number.isFinite(created) ? hours(now - created) : 0,
      last_touched_at: new Date(touched).toISOString(),
      idle_hours: hours(idleMs),
      driver: record.metrics?.driver ?? null,
      runtime: record.plan_runtime ?? null,
      lane: record.metrics?.lane ?? null,
      tool_id: record.tool_id ?? "plugin-hive",
      target_repo: record.target_repo ?? null,
      session_present: Boolean(record.session_id),
      transcript_turns: turns,
      workspace_path: record.workspace_path,
      workspace_on_disk: onDisk,
      workspace_bytes: onDisk && !options.skipBytes ? treeBytes(record.workspace_path) : null,
      in_cleanup_ledger: ledgerByRun.has(record.run_id),
      park_bundle: bundle,
      open_questions: open,
      resume: resumeHint(record, effective, turns, open, bundle),
      suspect_park: record.status === "waiting_on_human" && open.length > 0 && open.every((q) => q.suspect),
      stall: record.status === "stalled" ? (record.stall ?? null) : null,
    };
    if (stuck) {
      run.stuck_reason =
        `status is in_progress but nothing under the run directory has changed for ${hours(idleMs)}h ` +
        `(threshold ${staleHours}h). Minerva only advances inside a startRun/submitAnswers call, ` +
        `so a run idle this long is almost certainly one whose driving process died mid-turn.`;
    }
    runs.push(run);
  }

  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<RunStatus, number>;
  const byEffective = { ...byStatus, stuck: 0 } as Record<RunStatus | "stuck", number>;
  for (const run of runs) {
    byStatus[run.status]++;
    byEffective[run.effective_status]++;
  }
  const newest = runs.map((r) => r.created_at).filter(Boolean).sort().at(-1) ?? null;
  const distinct = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => !!v))].sort();

  const parked = runs.filter((r) => r.status === "waiting_on_human" && !r.suspect_park);
  const suspectParks = runs.filter((r) => r.suspect_park);
  const stalled = runs.filter((r) => r.status === "stalled");
  const stuck = runs.filter((r) => r.effective_status === "stuck");
  const onDisk = runs.filter((r) => r.workspace_on_disk);
  const bytes = options.skipBytes ? null : onDisk.reduce((sum, r) => sum + (r.workspace_bytes ?? 0), 0);
  const unconsumed = ledger.entries.filter((e) => e.workspace_on_disk);
  const terminalWithoutLedger = runs
    .filter((r) => (r.status === "complete" || r.status === "aborted") && r.workspace_on_disk && !r.in_cleanup_ledger)
    .map((r) => r.run_id);
  const sessionless = runs
    .filter((r) => r.status !== "complete" && r.status !== "aborted" && r.resume.continues_from === "none")
    .map((r) => r.run_id);

  return {
    report_format: REPORT_FORMAT_VERSION,
    generated_at: new Date(now).toISOString(),
    stale_threshold_hours: staleHours,
    instance: {
      home,
      home_exists: existsSync(home),
      host: hostname(),
      cli_version: cliVersion(),
      default_driver: process.env.MINERVA_DRIVER ?? "spawn",
      drivers_used: distinct(runs.map((r) => r.driver)),
      runtimes_used: distinct(runs.map((r) => r.runtime)),
      lanes_used: distinct(runs.map((r) => r.lane)),
    },
    runs: {
      total: runs.length,
      by_status: byStatus,
      by_effective_status: byEffective,
      newest_created_at: newest,
      unreadable,
    },
    parked,
    suspect_parks: suspectParks,
    stalled,
    stuck,
    disk: {
      workspaces_on_disk: onDisk.length,
      workspaces_missing: runs.length - onDisk.length,
      workspace_bytes: bytes,
      ledger_entries: ledger.entries.length,
      ledger_malformed_lines: ledger.malformed,
      ledger_unconsumed: unconsumed,
      terminal_without_ledger: terminalWithoutLedger,
    },
    attention: {
      unanswered_questions: parked.reduce((n, r) => n + r.open_questions.length, 0),
      parked_runs: parked.length,
      suspect_parks: suspectParks.length,
      stalled_runs: stalled.length,
      stuck_runs: stuck.length,
      sessionless_runs: sessionless,
      unreadable_runs: unreadable.length,
      unconsumed_cleanup_signals: unconsumed.length,
    },
    all_runs: runs,
  };
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return "not measured";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function renderText(r: MinervaReport): string {
  const out: string[] = [];
  const push = (line = "") => out.push(line);
  push(`Minerva report — ${r.generated_at}`);
  push();
  push("Instance");
  push(`  home            ${r.instance.home}${r.instance.home_exists ? "" : " (does not exist)"}`);
  push(`  host            ${r.instance.host}`);
  push(`  cli version     ${r.instance.cli_version ?? "unknown"}`);
  push(`  default driver  ${r.instance.default_driver}`);
  push(`  drivers used    ${r.instance.drivers_used.join(", ") || "none"}`);
  push(`  runtimes used   ${r.instance.runtimes_used.join(", ") || "none recorded"}`);
  push(`  lanes used      ${r.instance.lanes_used.join(", ") || "none recorded"}`);
  push();
  push(`Runs (${r.runs.total}${r.runs.newest_created_at ? `, newest created ${r.runs.newest_created_at}` : ""})`);
  const eff = r.runs.by_effective_status;
  push(`  complete ${eff.complete}   aborted ${eff.aborted}   waiting_on_human ${eff.waiting_on_human}   in_progress ${eff.in_progress}   stuck ${eff.stuck}   stalled ${eff.stalled}`);
  if (r.runs.unreadable.length > 0) {
    push(`  unreadable records: ${r.runs.unreadable.length}`);
    for (const u of r.runs.unreadable) push(`    ${u.run_id}  ${oneLine(u.error, 100)}`);
  }
  push();
  push(`Parked runs (${r.parked.length})`);
  if (r.parked.length === 0) push("  none");
  for (const run of r.parked) {
    push(`  ${run.run_id}  age ${run.age_hours}h  driver ${run.driver ?? "unknown"}${run.park_bundle ? `  bundle ${run.park_bundle}` : ""}`);
    if (run.open_questions.length === 0) push("    no open question recorded");
    for (const q of run.open_questions) push(`    ? [${q.id}, ${q.channel}] ${oneLine(q.text)}`);
    push(`    resumes from: ${run.resume.continues_from}`);
    push(`    to resume:    ${run.resume.command ?? "nothing can resume this run (no session, no transcript)"}`);
  }
  push();
  push(`Suspect parks (${r.suspect_parks.length}) — parked on turn output that was never parsed as a question`);
  if (r.suspect_parks.length === 0) push("  none");
  for (const run of r.suspect_parks) {
    push(`  ${run.run_id}  age ${run.age_hours}h  turns ${run.transcript_turns}  driver ${run.driver ?? "unknown"}`);
    for (const q of run.open_questions) push(`    ?? [${q.id}, ${q.channel}, confidence ${q.confidence ?? "unknown"}] ${oneLine(q.text)}`);
    push(`    if it is not a question: ${run.resume.retract_command ?? "nothing to retract"}`);
    push(`    if it is, answer it:     ${run.resume.command ?? "nothing can resume this run (no session, no transcript)"}`);
  }
  push();
  push(`Stalled runs (${r.stalled.length}) — last turn asked nothing and did not finish`);
  if (r.stalled.length === 0) push("  none");
  for (const run of r.stalled) {
    push(`  ${run.run_id}  idle ${run.idle_hours}h  turns ${run.transcript_turns}  driver ${run.driver ?? "unknown"}`);
    push(`    why: ${run.stall ? `${run.stall.kind}: ${oneLine(run.stall.text)}` : "no stall reason recorded"}`);
    push(`    next: ${run.resume.command}`);
  }
  push();
  push(`Stuck runs (${r.stuck.length}) — status in_progress, idle > ${r.stale_threshold_hours}h`);
  if (r.stuck.length === 0) push("  none");
  for (const run of r.stuck) {
    push(`  ${run.run_id}  idle ${run.idle_hours}h (last touched ${run.last_touched_at})  driver ${run.driver ?? "unknown"}`);
    push(`    why: ${run.stuck_reason}`);
    push(`    next: ${run.resume.command}`);
  }
  push();
  push("Disk (Minerva never deletes workspaces — AD-4; cleanup is an external system's job)");
  push(`  workspaces on disk  ${r.disk.workspaces_on_disk} of ${r.runs.total}  (${formatBytes(r.disk.workspace_bytes)})`);
  push(`  ledger entries      ${r.disk.ledger_entries}${r.disk.ledger_malformed_lines ? ` (+${r.disk.ledger_malformed_lines} malformed lines)` : ""}`);
  push(`  signalled, not yet cleaned  ${r.disk.ledger_unconsumed.length}`);
  if (r.disk.terminal_without_ledger.length > 0) {
    push(`  finished runs with a workspace but no ledger entry: ${r.disk.terminal_without_ledger.length}`);
  }
  push();
  push("Needs attention");
  const a = r.attention;
  const items = [
    a.unanswered_questions > 0 && `${a.unanswered_questions} unanswered question(s) across ${a.parked_runs} parked run(s)`,
    a.suspect_parks > 0 && `${a.suspect_parks} suspect park(s): parked on text that may not be a question`,
    a.stalled_runs > 0 && `${a.stalled_runs} stalled run(s)`,
    a.stuck_runs > 0 && `${a.stuck_runs} stuck run(s)`,
    a.sessionless_runs.length > 0 && `${a.sessionless_runs.length} open run(s) with no session and no transcript: ${a.sessionless_runs.join(", ")}`,
    a.unreadable_runs > 0 && `${a.unreadable_runs} unreadable run record(s)`,
    a.unconsumed_cleanup_signals > 0 && `${a.unconsumed_cleanup_signals} cleanup signal(s) nothing has consumed`,
  ].filter(Boolean) as string[];
  if (items.length === 0) push("  nothing");
  for (const item of items) push(`  - ${item}`);
  return out.join("\n") + "\n";
}

function esc(text: unknown): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// "9h", "2d 4h": how long ago, at the precision an operator triages at.
export function formatAge(hours: number): string {
  if (!Number.isFinite(hours) || hours < 0) return "unknown";
  if (hours < 1) return "under 1h";
  if (hours < 48) return `${Math.round(hours)}h`;
  const days = Math.floor(hours / 24);
  const rest = Math.round(hours - days * 24);
  return rest === 0 ? `${days}d` : `${days}d ${rest}h`;
}

function utcStamp(iso: string): string {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso) ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : iso;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// Design tokens: .pHive/brand/design-tokens.json is the source of truth and src/brand-tokens.test.ts
// fails if these values drift from it or if a text pair falls under WCAG AA. Single self-contained
// file: inline CSS, no scripts, no fonts or images fetched.
export const REPORT_CSS = `
:root{color-scheme:light dark;--mn-bg:#F4E9D8;--mn-surface:#FFFDF7;--mn-surface-2:#FBF3E3;--mn-text:#1E2A4A;--mn-muted:#4A5470;--mn-accent:#6E5220;--mn-line:#D8CBB2;--mn-line-strong:#7D7360;--mn-needs-fg:#6E5220;--mn-needs-bg:#F6E2B0;--mn-stuck-fg:#8A2A1E;--mn-stuck-bg:#F8D9D2;--mn-ok-fg:#1F6B43;--mn-ok-bg:#D6EBDD;--mn-progress-fg:#2B4A9A;--mn-progress-bg:#DDE5F8;--mn-off-fg:#4A5470;--mn-off-bg:#E6DFCF;--mn-shadow:rgba(30,42,74,.10)}
@media (prefers-color-scheme:dark){:root{--mn-bg:#12162A;--mn-surface:#1E2A4A;--mn-surface-2:#26355C;--mn-text:#F4E9D8;--mn-muted:#B8B6C8;--mn-accent:#E3BC72;--mn-line:#34416A;--mn-line-strong:#7782A8;--mn-needs-fg:#F5C46B;--mn-needs-bg:#3D3317;--mn-stuck-fg:#FFB4A8;--mn-stuck-bg:#4D2220;--mn-ok-fg:#8FD6A6;--mn-ok-bg:#173A2B;--mn-progress-fg:#B4C6FF;--mn-progress-bg:#223570;--mn-off-fg:#B8B6C8;--mn-off-bg:#2D3350;--mn-shadow:rgba(0,0,0,.35)}}
*,*::before,*::after{box-sizing:border-box}
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
body{margin:0;background:var(--mn-bg);color:var(--mn-text);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:980px;margin:0 auto;padding:0 20px}
a{color:var(--mn-accent);text-underline-offset:3px}
a:focus-visible,summary:focus-visible{outline:3px solid var(--mn-text);outline-offset:2px;border-radius:3px}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
h1,h2{font-family:Georgia,"Iowan Old Style",ui-serif,serif;font-weight:700;line-height:1.2;margin:0}
.sr-only{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
.skip{position:absolute;left:-999px;top:8px;background:var(--mn-text);color:var(--mn-bg);padding:8px 14px;border-radius:6px;z-index:10}
.skip:focus{left:12px}
.top{padding-top:28px;padding-bottom:8px}
.brand{display:flex;align-items:center;gap:12px}
.brand svg{width:44px;height:44px;flex:none;border-radius:11px}
.brand h1{font-size:clamp(26px,5vw,34px)}
.brand .kind{font:600 12px/1 ui-monospace,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--mn-muted)}
.what{margin:12px 0 0;max-width:68ch;font-size:17px}
.meta{margin:8px 0 0;color:var(--mn-muted);font-size:14px}
.meta b{color:var(--mn-text);font-weight:600}
section.verdict{margin:20px 0 0;padding:20px 22px;background:var(--mn-surface);border:1px solid var(--mn-line-strong);border-left-width:6px;border-radius:12px;box-shadow:0 6px 24px var(--mn-shadow)}
section.verdict.v-needs{border-left-color:var(--mn-needs-fg)}section.verdict.v-stuck{border-left-color:var(--mn-stuck-fg)}section.verdict.v-ok{border-left-color:var(--mn-ok-fg)}
.verdict h2{font-size:clamp(20px,3.6vw,26px)}
.verdict p{margin:6px 0 0;color:var(--mn-muted)}
.flags{list-style:none;margin:14px 0 0;padding:0;display:grid;gap:8px}
.flags li{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px}
.flags a{display:inline-block;padding:8px 0}
.badge{display:inline-flex;align-items:center;gap:6px;padding:3px 10px 3px 8px;border-radius:9999px;font-size:13px;font-weight:700;line-height:1.4;white-space:nowrap}
.badge svg{width:14px;height:14px;flex:none}
.t-needs{background:var(--mn-needs-bg);color:var(--mn-needs-fg)}.t-stuck{background:var(--mn-stuck-bg);color:var(--mn-stuck-fg)}.t-ok{background:var(--mn-ok-bg);color:var(--mn-ok-fg)}.t-progress{background:var(--mn-progress-bg);color:var(--mn-progress-fg)}.t-off{background:var(--mn-off-bg);color:var(--mn-off-fg)}
.sections{display:flex;flex-wrap:nowrap;overflow-x:auto;gap:4px 6px;margin:18px 0 0;padding:10px 0;border-block:1px solid var(--mn-line);position:sticky;top:0;background:var(--mn-bg);z-index:5}
.sections a{flex:none;padding:10px 14px;min-height:44px;display:inline-flex;align-items:center;gap:6px;border-radius:9999px;text-decoration:none;color:var(--mn-text);font-size:14px;font-weight:600;transition:background-color .15s ease}
.sections a:hover{background:var(--mn-surface-2)}
.sections a span{color:var(--mn-muted);font-weight:500}
section{padding:32px 0 4px;scroll-margin-top:64px}
h2.h{font-size:clamp(21px,3.4vw,26px);margin-bottom:6px}
.lede{margin:0 0 16px;color:var(--mn-muted);max-width:68ch}
.empty{margin:0;padding:16px 18px;background:var(--mn-surface);border:1px dashed var(--mn-line-strong);border-radius:10px;color:var(--mn-muted)}
.cards{list-style:none;margin:0;padding:0;display:grid;gap:14px}
.card{background:var(--mn-surface);border:1px solid var(--mn-line-strong);border-radius:12px;padding:16px 18px;transition:box-shadow .2s ease,transform .2s ease}
.card:hover{box-shadow:0 8px 22px var(--mn-shadow)}
.card-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}
.repo{font-size:18px}
.age{margin-left:auto;color:var(--mn-muted);font-size:14px;font-variant-numeric:tabular-nums}
.sel{user-select:all;-webkit-user-select:all}
.id{font-size:12.5px;color:var(--mn-text);background:var(--mn-surface-2);border:1px solid var(--mn-line);border-radius:6px;padding:2px 6px;white-space:nowrap;max-width:100%;overflow-x:auto}
.facts{margin:8px 0 0;color:var(--mn-muted);font-size:14px}
.q{margin:14px 0 0;padding:0;list-style:none;display:grid;gap:8px}
.q li{padding-left:14px;border-left:4px solid var(--mn-needs-fg);font-size:21px;line-height:1.35;font-family:Georgia,"Iowan Old Style",ui-serif,serif}
.q .qid{display:block;font:600 12px/1.6 ui-monospace,Menlo,monospace;color:var(--mn-muted);letter-spacing:.04em}
.why{margin:12px 0 0}
.cmd-label{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px;margin:14px 0 6px;font:700 12px/1.4 ui-monospace,Menlo,monospace;letter-spacing:.1em;text-transform:uppercase;color:var(--mn-muted)}
.cmd-label small{font:500 13px/1.4 system-ui,sans-serif;letter-spacing:0;text-transform:none}
.cmd{margin:0;padding:12px 14px;background:var(--mn-bg);border:1px solid var(--mn-line-strong);border-radius:8px;font-size:13.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;cursor:copy}
.cmd:hover{border-color:var(--mn-text)}
.hint{margin:8px 0 0;font-size:14px;color:var(--mn-muted)}
table{width:100%;border-collapse:collapse;background:var(--mn-surface);border:1px solid var(--mn-line-strong);border-radius:12px;overflow:hidden}
caption{text-align:left;padding:0 0 8px;font-weight:600;color:var(--mn-muted);font-size:14px;caption-side:top}
th,td{padding:11px 14px;text-align:left;vertical-align:top;border-bottom:1px solid var(--mn-line)}
thead th{background:var(--mn-surface-2);font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:var(--mn-muted)}
tbody tr:last-child>*{border-bottom:0}
tbody tr{transition:background-color .15s ease}tbody tr:hover{background:var(--mn-surface-2)}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
td.n{font-weight:700;font-size:18px}
th.plain{font-weight:400}th.name{font-weight:600}
.bar{display:flex;height:12px;margin:0 0 16px;border-radius:9999px;overflow:hidden;background:var(--mn-off-bg);border:1px solid var(--mn-line-strong)}
.bar i{display:block;height:100%}.bar .b-ok{background:var(--mn-ok-fg)}.bar .b-needs{background:var(--mn-needs-fg)}.bar .b-stuck{background:var(--mn-stuck-fg)}.bar .b-progress{background:var(--mn-progress-fg)}.bar .b-off{background:var(--mn-off-fg)}
p.legend{display:flex;flex-wrap:wrap;gap:6px 18px;margin:0 0 8px;font-size:14px;color:var(--mn-muted)}
.legend span{display:inline-flex;align-items:center;gap:6px}.legend b{color:var(--mn-text);font-variant-numeric:tabular-nums}
.legend i.sw{width:14px;height:14px;border-radius:4px;border:1px solid var(--mn-line-strong)}
.legend i.b-ok{background:var(--mn-ok-fg)}.legend i.b-needs{background:repeating-linear-gradient(135deg,var(--mn-needs-fg) 0 3px,var(--mn-needs-bg) 3px 6px)}.legend i.b-stuck{background:repeating-linear-gradient(45deg,var(--mn-stuck-fg) 0 3px,var(--mn-stuck-bg) 3px 6px)}.legend i.b-progress{background:radial-gradient(var(--mn-progress-fg) 35%,var(--mn-progress-bg) 40%) 0 0/6px 6px}.legend i.b-off{background:var(--mn-off-fg)}
.bar .b-needs{background:repeating-linear-gradient(135deg,var(--mn-needs-fg) 0 3px,var(--mn-needs-bg) 3px 6px)}.bar .b-stuck{background:repeating-linear-gradient(45deg,var(--mn-stuck-fg) 0 3px,var(--mn-stuck-bg) 3px 6px)}.bar .b-progress{background:radial-gradient(var(--mn-progress-fg) 35%,var(--mn-progress-bg) 40%) 0 0/6px 6px}
dl.kv{display:grid;grid-template-columns:minmax(120px,200px) 1fr;margin:0;background:var(--mn-surface);border:1px solid var(--mn-line-strong);border-radius:12px;overflow:hidden}
dl.kv dt,dl.kv dd{margin:0;padding:10px 14px;border-bottom:1px solid var(--mn-line)}
dl.kv dt{color:var(--mn-muted);font-weight:600;background:var(--mn-surface-2)}
dl.kv dt:last-of-type,dl.kv dd:last-of-type{border-bottom:0}
dl.kv dd{overflow-wrap:anywhere}
dl.terms dt{font-family:ui-monospace,Menlo,monospace;font-size:14px;color:var(--mn-text)}
.foot{margin:40px 0 0;padding:20px 0 48px;border-top:1px solid var(--mn-line);color:var(--mn-muted);font-size:14px}
.foot p{margin:0 0 6px}
@media (max-width:640px){
 .wrap{padding:0 16px}
 .sections{position:static}
 .sections a{padding:8px 12px}
 thead{position:absolute;left:-9999px}
 table,tbody{display:block}
 tbody tr{display:grid;grid-template-columns:1fr auto;gap:2px 12px;align-items:center;padding:12px 14px;border-bottom:1px solid var(--mn-line)}tbody tr:last-child{border-bottom:0}
 th,td{display:block;border:0;padding:0}
 td.n{text-align:right;font-size:20px}
 td:last-child{grid-column:1/-1;color:var(--mn-muted);font-size:14px}
 .card-head .age{margin-left:0;flex-basis:100%}
 dl.kv{grid-template-columns:minmax(92px,120px) 1fr}dl.kv dt,dl.kv dd{padding:8px 12px}
}
@media (prefers-reduced-motion:no-preference){
 @keyframes mn-rise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
 @keyframes mn-grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
 @keyframes mn-flash{0%{box-shadow:0 0 0 0 var(--mn-accent)}30%{box-shadow:0 0 0 4px var(--mn-accent)}100%{box-shadow:0 0 0 0 transparent}}
 section.verdict,.card,main>section>table,dl.kv{animation:mn-rise .48s cubic-bezier(.2,0,0,1) backwards}
 .cards>li:nth-child(2){animation-delay:60ms}.cards>li:nth-child(3){animation-delay:120ms}.cards>li:nth-child(n+4){animation-delay:180ms}
 .flags li{animation:mn-rise .36s cubic-bezier(.2,0,0,1) backwards}.flags li:nth-child(2){animation-delay:60ms}.flags li:nth-child(3){animation-delay:120ms}.flags li:nth-child(n+4){animation-delay:180ms}
 .bar i{transform-origin:left;animation:mn-grow .6s cubic-bezier(.2,0,0,1) .15s backwards}
 .card:hover{transform:translateY(-2px)}
 .card:target,section:target h2{animation:mn-flash .9s ease-out}
 .cmd{transition:border-color .12s ease,background-color .2s ease}.cmd:active{background:var(--mn-surface-2)}
}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{transition:none!important;animation:none!important}}
@media print{.sections,.skip{display:none}body{background:#fff;color:#000}.card,table,dl.kv{box-shadow:none}}
`;

// Status glyphs: every status shows an icon AND a word, so colour is never the only signal.
const ICONS: Record<string, string> = {
  needs: '<path d="M8 1.5a4.5 4.5 0 0 0-4.5 4.5h2.2a2.3 2.3 0 1 1 3.4 2c-.9.5-1.6 1.2-1.6 2.5v.5h2.2v-.3c0-.6.3-.9 1-1.3A4.5 4.5 0 0 0 8 1.5zM7 12.5h2.2v2.2H7z"/>',
  stuck: '<path d="M8 1 .8 14h14.4L8 1zm-1 4.5h2v4.2H7V5.5zm0 5.6h2v2H7v-2z"/>',
  ok: '<path d="M6.3 11.6 2.7 8l1.4-1.4 2.2 2.2 5.6-5.6 1.4 1.4-7 7z"/>',
  progress: '<path d="M2 6.6h2.8v2.8H2V6.6zm4.6 0h2.8v2.8H6.6V6.6zm4.6 0H14v2.8h-2.8V6.6z"/>',
  off: '<path d="m4.2 2.8 3.8 3.8 3.8-3.8 1.4 1.4L9.4 8l3.8 3.8-1.4 1.4L8 9.4l-3.8 3.8-1.4-1.4L6.6 8 2.8 4.2l1.4-1.4z"/>',
};
const OWL_BADGE =
  '<rect x="2" y="2" width="60" height="60" rx="15" fill="#1E2A4A"/><g fill="#F4E9D8"><polygon points="13,29 22,9 30,29"/><polygon points="34,29 42,9 51,29"/><path d="M32,59C19,59 11,48 11,36C11,29 14,24 19,23L45,23C50,24 53,29 53,36C53,48 45,59 32,59Z"/></g><circle cx="22" cy="36" r="8" fill="#1E2A4A"/><circle cx="42" cy="36" r="8" fill="#1E2A4A"/><circle cx="22" cy="36" r="2.6" fill="#C99A46"/><circle cx="42" cy="36" r="2.6" fill="#C99A46"/><polygon points="27,40 37,40 32,50" fill="#C99A46"/>';
const FAVICON = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${OWL_BADGE}</svg>`)}`;

type Tone = "needs" | "stuck" | "ok" | "progress" | "off";
function badge(tone: Tone, label: string): string {
  return `<span class="badge t-${tone}"><svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">${ICONS[tone]}</svg>${esc(label)}</span>`;
}

const RESUMES_FROM: Record<ResumeHint["continues_from"], string> = {
  session: "the saved driver session",
  replay: "a replay of the transcript",
  none: "nothing: no session and no transcript",
};

// Single self-contained file (inline CSS, no scripts, nothing fetched): the artefact you hand to
// someone. Printed to stdout; the caller chooses where it goes.
export function renderHtml(r: MinervaReport): string {
  const eff = r.runs.by_effective_status;
  const a = r.attention;
  const questions = a.unanswered_questions;

  // What needs a person, most urgent first. Informational items never change the verdict.
  const flags: { tone: Tone; label: string; text: string; href: string; urgent: boolean }[] = [];
  if (r.parked.length > 0) flags.push({ tone: "needs", label: "Needs your answer", text: `${plural(r.parked.length, "parked run")} with ${plural(questions, "open question")}`, href: "#parked", urgent: true });
  if (r.suspect_parks.length > 0) flags.push({ tone: "needs", label: "Suspect park", text: `${plural(r.suspect_parks.length, "run")} parked on text that may not be a question`, href: "#suspect", urgent: true });
  if (r.stalled.length > 0) flags.push({ tone: "stuck", label: "Stalled", text: `${plural(r.stalled.length, "run")} stopped without asking anything`, href: "#stalled", urgent: true });
  if (r.stuck.length > 0) flags.push({ tone: "stuck", label: "Stuck", text: `${plural(r.stuck.length, "run")} stopped mid-turn`, href: "#stuck", urgent: true });
  if (a.sessionless_runs.length > 0) flags.push({ tone: "stuck", label: "Can't resume", text: `${plural(a.sessionless_runs.length, "open run")} with no session and no transcript`, href: "#runs", urgent: true });
  if (a.unreadable_runs > 0) flags.push({ tone: "stuck", label: "Unreadable", text: `${plural(a.unreadable_runs, "run record")} could not be read`, href: "#runs", urgent: true });
  if (a.unconsumed_cleanup_signals > 0) flags.push({ tone: "progress", label: "Cleanup pending", text: `${plural(a.unconsumed_cleanup_signals, "workspace")} signalled for cleanup but still on disk`, href: "#disk", urgent: false });
  if (r.disk.terminal_without_ledger.length > 0) flags.push({ tone: "off", label: "Not queued", text: `${plural(r.disk.terminal_without_ledger.length, "finished run")} with a workspace but no cleanup entry`, href: "#disk", urgent: false });

  const headline: string[] = [];
  if (r.parked.length > 0) headline.push(`${plural(r.parked.length, "run")} waiting for your answer`);
  if (r.stuck.length > 0) headline.push(`${r.stuck.length} stuck`);
  const urgentOther = flags.filter((f) => f.urgent && f.href !== "#parked" && f.href !== "#stuck").length;
  if (urgentOther > 0) headline.push(`${urgentOther} more to check`);
  const vTone = r.parked.length > 0 || r.stuck.length > 0 || urgentOther > 0 ? (r.stuck.length > 0 || urgentOther > 0 ? "stuck" : "needs") : "ok";
  const verdictTitle = headline.length > 0 ? headline.join(", ") : "All clear: nothing needs you";
  const verdictLede =
    headline.length > 0
      ? "Minerva never advances a run in the background. These are waiting on you."
      : `${plural(r.runs.total, "run")} on this instance, none parked on a question and none stuck.`;

  const flagList = flags.length === 0 ? "" : `<ul class="flags">${flags.map((f) => `<li>${badge(f.tone, f.label)}<a href="${f.href}">${esc(f.text)}</a></li>`).join("")}</ul>`;

  const runCard = (run: ReportRun, body: string, tone: Tone, label: string, ageLabel: string, ageValue: string) =>
    `<li class="card" id="run-${esc(run.run_id)}"><div class="card-head">${badge(tone, label)}<strong class="repo">${esc(run.target_repo ?? "no target repo")}</strong><span class="age">${ageLabel} ${esc(ageValue)}</span></div>${body}</li>`;
  const facts = (run: ReportRun) =>
    `<p class="facts">run <code class="id sel">${esc(run.run_id)}</code> · driver ${esc(run.driver ?? "unknown")}${run.lane ? ` · lane ${esc(run.lane)}` : ""}</p>`;
  const command = (label: string, cmd: string | null, none: string) =>
    cmd
      ? `<span class="cmd-label">${label}<small>click the command to select all of it, then copy</small></span><pre class="cmd sel"><code>${esc(cmd)}</code></pre>`
      : `<p class="why"><strong>${label}:</strong> ${esc(none)}</p>`;

  const parkedCards =
    r.parked.length === 0
      ? `<p class="empty">Nothing is waiting for an answer. A run that needs a person appears here with its question and the command that resumes it.</p>`
      : `<ol class="cards">${r.parked
          .map((run) =>
            runCard(
              run,
              `${run.open_questions.length === 0 ? `<p class="why">No open question is recorded for this run.</p>` : `<ul class="q">${run.open_questions.map((q) => `<li><span class="qid">${esc(q.id)} · ${esc(q.channel)}${q.required === false ? " · optional" : ""}</span>${esc(q.text)}</li>`).join("")}</ul>`}
${command("To resume", run.resume.command, "nothing can resume this run (no session and no transcript)")}
${facts(run)}<p class="hint">Continues from ${RESUMES_FROM[run.resume.continues_from]}.</p>`,
              "needs",
              "Waiting for you",
              "waiting",
              formatAge(run.age_hours),
            ),
          )
          .join("\n")}</ol>`;

  const suspectCards =
    r.suspect_parks.length === 0
      ? `<p class="empty">No suspect park. A park is suspect when the text it waits on is a turn's raw output that was never parsed as a question.</p>`
      : `<ol class="cards">${r.suspect_parks
          .map((run) =>
            runCard(
              run,
              `<ul class="q">${run.open_questions.map((q) => `<li><span class="qid">${esc(q.id)} · ${esc(q.channel)} · confidence ${esc(q.confidence ?? "unknown")}</span>${esc(q.text)}</li>`).join("")}</ul>
<p class="why">This text was not parsed as a question. Read it: if it asks nothing, retract it; if it does, answer it.</p>
${command("If it is not a question", run.resume.retract_command ?? null, "no command applies")}
${command("If it is, answer it", run.resume.command, "nothing can resume this run (no session and no transcript)")}
${facts(run)}<p class="hint">${esc(plural(run.transcript_turns, "turn"))} so far.</p>`,
              "needs",
              "Suspect park",
              "parked",
              formatAge(run.age_hours),
            ),
          )
          .join("\n")}</ol>`;

  const stalledCards =
    r.stalled.length === 0
      ? `<p class="empty">No stalled run. A run stalls when its last turn asked nothing and did not finish the work.</p>`
      : `<ol class="cards">${r.stalled
          .map((run) =>
            runCard(
              run,
              `<p class="why">${esc(run.stall ? `${run.stall.kind === "retracted" ? "Its question was retracted" : "Its last turn asked nothing"}: ${oneLine(run.stall.text, 200)}` : "No stall reason is recorded.")}</p>
${command("To close it", run.resume.command, "no command applies")}
<p class="hint"><strong>What this does:</strong> marks the run aborted and records a cleanup entry. The workspace stays on disk; Minerva never deletes it. Aborting cannot be undone.</p>
${facts(run)}`,
              "stuck",
              "Stalled",
              "idle",
              formatAge(run.idle_hours),
            ),
          )
          .join("\n")}</ol>`;

  const stuckCards =
    r.stuck.length === 0
      ? `<p class="empty">No run looks abandoned. A run counts as stuck when it says in_progress but nothing has changed for over ${esc(r.stale_threshold_hours)}h.</p>`
      : `<ol class="cards">${r.stuck
          .map((run) =>
            runCard(
              run,
              `<p class="why">${esc(run.stuck_reason)}</p>
${command("To give up on it", run.resume.command, "no command applies")}
<p class="hint"><strong>What this does:</strong> marks the run aborted and records a cleanup entry. The workspace stays on disk; Minerva never deletes it. Aborting cannot be undone.</p>
${facts(run)}<p class="hint">Last touched ${esc(utcStamp(run.last_touched_at))}.</p>`,
              "stuck",
              "Stuck",
              "idle",
              formatAge(run.idle_hours),
            ),
          )
          .join("\n")}</ol>`;

  const statusRows: { tone: Tone; label: string; count: number; means: string }[] = [
    { tone: "needs", label: "Waiting on a human", count: eff.waiting_on_human, means: "Parked on a question. Answer it and the run resumes." },
    { tone: "stuck", label: "Stalled", count: eff.stalled, means: "Last turn asked nothing and did not finish. Nothing is waiting on anyone; inspect and close it." },
    { tone: "stuck", label: "Stuck", count: eff.stuck, means: `Says in_progress but untouched for over ${r.stale_threshold_hours}h; its driver likely died.` },
    { tone: "progress", label: "Running", count: eff.in_progress, means: "A driver is working on a turn right now." },
    { tone: "ok", label: "Complete", count: eff.complete, means: "Finished with an epic and stories." },
    { tone: "off", label: "Aborted", count: eff.aborted, means: "Stopped on purpose; nothing will resume it." },
  ];
  const barClass: Record<Tone, string> = { needs: "b-needs", stuck: "b-stuck", progress: "b-progress", ok: "b-ok", off: "b-off" };
  const total = Math.max(1, r.runs.total);
  const legend = r.runs.total === 0 ? "" : `<p class="legend">${statusRows.filter((s) => s.count > 0).map((s) => `<span><i class="sw ${barClass[s.tone]}"></i><b>${s.count}</b> ${esc(s.label.toLowerCase())}</span>`).join("")}</p>`;
  const bar = r.runs.total === 0 ? "" : `<div class="bar" role="img" aria-label="${esc(`${plural(r.runs.total, "run")}: ${statusRows.map((s) => `${s.count} ${s.label.toLowerCase()}`).join(", ")}`)}">${statusRows.filter((s) => s.count > 0).map((s) => `<i class="${barClass[s.tone]}" style="width:${((s.count / total) * 100).toFixed(2)}%"></i>`).join("")}</div>`;
  const unreadableRows = r.runs.unreadable.map((u) => `<tr><td>${badge("stuck", "Unreadable")}</td><td class="n">1</td><td><code>${esc(u.run_id)}</code>: ${esc(oneLine(u.error, 120))}</td></tr>`).join("");

  const diskRows: { name: string; value: string; means: string; flag?: boolean }[] = [
    { name: "Workspaces on disk", value: `${r.disk.workspaces_on_disk} of ${r.runs.total}`, means: "One folder per run, holding its git worktree." },
    { name: "Disk used", value: formatBytes(r.disk.workspace_bytes), means: "Total size of those workspaces." },
    { name: "Cleanup entries", value: String(r.disk.ledger_entries), means: "Runs Minerva has told an external cleaner it is done with (the ledger)." },
    { name: "Signalled, not yet cleaned", value: String(r.disk.ledger_unconsumed.length), means: "In the ledger, but the workspace is still on disk.", flag: r.disk.ledger_unconsumed.length > 0 },
    { name: "Finished, never queued", value: String(r.disk.terminal_without_ledger.length), means: "Complete or aborted runs whose workspace is on disk but not in the ledger.", flag: r.disk.terminal_without_ledger.length > 0 },
  ];

  const inst = (k: string, v: string) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`;
  const term = (k: string, v: string) => `<dt>${esc(k)}</dt><dd>${v}</dd>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="generator" content="minerva report">
<title>Minerva report — ${esc(r.instance.host)}</title>
<link rel="icon" href="${FAVICON}">
<style>${REPORT_CSS}</style></head><body>
<a class="skip" href="#main">Skip to the report</a>
<header class="wrap top">
<div class="brand"><svg viewBox="0 0 64 64" role="img" aria-label="Minerva owl mark">${OWL_BADGE}</svg><div><div class="kind">Instance report</div><h1>Minerva report</h1></div></div>
<p class="what">Minerva turns an idea into a spec and a plan, headless. It parks a run on disk when it needs an answer. This report shows which runs are waiting on you. <a href="https://mdostal.github.io/minerva/docs/">What is Minerva?</a> · <a href="#terms">Terms</a></p>
<p class="meta">Snapshot of <b>${esc(r.instance.host)}</b> · generated <time datetime="${esc(r.generated_at)}">${esc(utcStamp(r.generated_at))}</time> · Minerva ${esc(r.instance.cli_version ?? "version unknown")}. Run <code>minerva report --html</code> again for fresh data.</p>
</header>
<div class="wrap">
<section class="verdict v-${vTone}" aria-labelledby="h-verdict"><h2 id="h-verdict">${esc(verdictTitle)}</h2><p>${esc(verdictLede)}</p>${flagList}</section>
<nav class="sections" aria-label="Report sections"><a href="#parked">Waiting on you <span>${r.parked.length}</span></a><a href="#suspect">Suspect <span>${r.suspect_parks.length}</span></a><a href="#stalled">Stalled <span>${r.stalled.length}</span></a><a href="#stuck">Stuck <span>${r.stuck.length}</span></a><a href="#runs">Runs <span>${r.runs.total}</span></a><a href="#disk">Disk</a><a href="#instance">Instance</a><a href="#terms">Terms</a></nav>
<main id="main">
<section id="parked" aria-labelledby="h-parked"><h2 class="h" id="h-parked">Waiting on you (${r.parked.length})</h2><p class="lede">Runs parked on a question. Answer one and Minerva picks the run up from disk, minutes or days later.</p>
${parkedCards}</section>
<section id="suspect" aria-labelledby="h-suspect"><h2 class="h" id="h-suspect">Suspect parks (${r.suspect_parks.length})</h2><p class="lede">Runs parked on text that was never parsed as a question. They may be waiting on nothing.</p>
${suspectCards}</section>
<section id="stalled" aria-labelledby="h-stalled"><h2 class="h" id="h-stalled">Stalled (${r.stalled.length})</h2><p class="lede">Runs that stopped without asking anything and without finishing.</p>
${stalledCards}</section>
<section id="stuck" aria-labelledby="h-stuck"><h2 class="h" id="h-stuck">Stuck (${r.stuck.length})</h2><p class="lede">Runs that claim to be working but have gone quiet.</p>
${stuckCards}</section>
<section id="runs" aria-labelledby="h-runs"><h2 class="h" id="h-runs">Runs (${r.runs.total})</h2><p class="lede">Every run on this instance by state${r.runs.newest_created_at ? `; newest started ${esc(utcStamp(r.runs.newest_created_at))}` : ""}.</p>
${legend}${bar}<table><caption class="sr-only">Runs by state</caption><thead><tr><th scope="col">State</th><th scope="col" class="n">Runs</th><th scope="col">What it means</th></tr></thead><tbody>
${statusRows.map((s) => `<tr><th scope="row" class="plain">${badge(s.tone, s.label)}</th><td class="n">${s.count}</td><td>${esc(s.means)}</td></tr>`).join("\n")}${unreadableRows}
</tbody></table></section>
<section id="disk" aria-labelledby="h-disk"><h2 class="h" id="h-disk">Disk</h2><p class="lede">Minerva never deletes a workspace (design rule AD-4). It records a cleanup entry and leaves deleting to an external system.</p>
<table><caption class="sr-only">Workspace disk use</caption><thead><tr><th scope="col">Measure</th><th scope="col" class="n">Value</th><th scope="col">What it means</th></tr></thead><tbody>
${diskRows.map((d) => `<tr><th scope="row" class="name">${esc(d.name)}${d.flag ? ` ${badge("off", "Check")}` : ""}</th><td class="n">${esc(d.value)}</td><td>${esc(d.means)}</td></tr>`).join("\n")}
</tbody></table></section>
<section id="instance" aria-labelledby="h-instance"><h2 class="h" id="h-instance">Instance</h2><p class="lede">Where this snapshot came from.</p>
<dl class="kv">${[
    inst("Home", r.instance.home + (r.instance.home_exists ? "" : " (does not exist)")),
    inst("Host", r.instance.host),
    inst("CLI version", r.instance.cli_version ?? "unknown"),
    inst("Default driver", r.instance.default_driver),
    inst("Drivers used", r.instance.drivers_used.join(", ") || "none"),
    inst("Runtimes used", r.instance.runtimes_used.join(", ") || "none recorded"),
    inst("Lanes used", r.instance.lanes_used.join(", ") || "none recorded"),
  ].join("")}</dl></section>
<section id="terms" aria-labelledby="h-terms"><h2 class="h" id="h-terms">Terms</h2><p class="lede">The words this report uses.</p>
<dl class="kv terms">${[
    term("parked", "A run that stopped because it needs an answer. Its state is on disk; nothing is running."),
    term("driver", "How Minerva talks to the planning tool: <code>spawn</code> runs one process per turn, <code>forked</code> uses the hive question protocol."),
    term("lane", "The model and tool combination a run was driven with, such as <code>claude:haiku</code>."),
    term("ledger", "A file of runs whose workspaces are safe to delete. Minerva writes it; another system acts on it."),
    term("AD-4", "The rule that Minerva itself never deletes workspaces."),
  ].join("")}</dl></section>
</main>
<footer class="foot"><p>Read-only: this report only read files under the Minerva home. It changed nothing, opened no network connection and loaded nothing from the web.</p><p>Documentation: <a href="https://mdostal.github.io/minerva/docs/">mdostal.github.io/minerva/docs</a> · Source: <a href="https://github.com/mdostal/minerva">github.com/mdostal/minerva</a></p></footer>
</div>
</body></html>
`;
}
