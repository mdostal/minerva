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
import { minervaHome, parseTranscript, runDir, transcriptPath, type RunRecord, type RunStatus } from "./run-manager.ts";

export const REPORT_FORMAT_VERSION = 1;
export const DEFAULT_STALE_HOURS = 6;

const STATUSES: RunStatus[] = ["in_progress", "waiting_on_human", "complete", "aborted"];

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
}

export interface ReportQuestion {
  id: string;
  text: string;
  channel: string;
  required: boolean | null;
  escalated_at: string | null;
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
  parked: ReportRun[];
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
    return { kind: "answer", continues_from: continuesFrom, command };
  }
  if (effective === "stuck" || record.status === "waiting_on_human") {
    // Stuck in_progress, or parked with nothing left to answer: no command advances it safely;
    // the honest next step is to inspect and abort.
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

  const parked = runs.filter((r) => r.status === "waiting_on_human");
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
  push(`  complete ${eff.complete}   aborted ${eff.aborted}   waiting_on_human ${eff.waiting_on_human}   in_progress ${eff.in_progress}   stuck ${eff.stuck}`);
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

// Single self-contained file (inline CSS, no scripts, no external assets) — the artefact you hand
// to someone. Printed to stdout; the caller chooses where it goes.
export function renderHtml(r: MinervaReport): string {
  const rows = (cells: unknown[][]) => cells.map((c) => `<tr>${c.map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("\n");
  const eff = r.runs.by_effective_status;
  const parked = r.parked.length === 0 ? "<p>None.</p>" : `<table><tr><th>Run</th><th>Age (h)</th><th>Driver</th><th>Open question(s)</th><th>To resume</th></tr>
${r.parked.map((run) => `<tr><td><code>${esc(run.run_id)}</code></td><td>${esc(run.age_hours)}</td><td>${esc(run.driver ?? "unknown")}</td><td>${run.open_questions.map((q) => `<div>[${esc(q.id)}, ${esc(q.channel)}] ${esc(q.text)}</div>`).join("") || "none recorded"}</td><td><code>${esc(run.resume.command ?? "nothing can resume this run")}</code></td></tr>`).join("\n")}</table>`;
  const stuck = r.stuck.length === 0 ? "<p>None.</p>" : `<table><tr><th>Run</th><th>Idle (h)</th><th>Last touched</th><th>Why stuck</th></tr>
${rows(r.stuck.map((run) => [run.run_id, run.idle_hours, run.last_touched_at, run.stuck_reason]))}</table>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Minerva report — ${esc(r.instance.host)}</title>
<style>
body{font:14px/1.45 system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem;color:#1d1d1f}
table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}td,th{border:1px solid #d0d0d6;padding:.35rem .5rem;text-align:left;vertical-align:top}
th{background:#f3f3f6}code{font-size:12px}h2{margin-top:2rem}
@media (prefers-color-scheme:dark){body{background:#151517;color:#e8e8ea}td,th{border-color:#3a3a40}th{background:#222226}}
</style></head><body>
<h1>Minerva report</h1>
<p>Generated ${esc(r.generated_at)} · stale threshold ${esc(r.stale_threshold_hours)}h</p>
<h2>Instance</h2>
<table>${rows([
    ["home", r.instance.home],
    ["host", r.instance.host],
    ["CLI version", r.instance.cli_version ?? "unknown"],
    ["default driver", r.instance.default_driver],
    ["drivers used", r.instance.drivers_used.join(", ") || "none"],
    ["runtimes used", r.instance.runtimes_used.join(", ") || "none recorded"],
    ["lanes used", r.instance.lanes_used.join(", ") || "none recorded"],
  ])}</table>
<h2>Runs (${r.runs.total})</h2>
<table><tr><th>complete</th><th>aborted</th><th>waiting_on_human</th><th>in_progress</th><th>stuck</th><th>unreadable</th></tr>
<tr><td>${eff.complete}</td><td>${eff.aborted}</td><td>${eff.waiting_on_human}</td><td>${eff.in_progress}</td><td>${eff.stuck}</td><td>${r.runs.unreadable.length}</td></tr></table>
<h2>Parked runs (${r.parked.length})</h2>
${parked}
<h2>Stuck runs (${r.stuck.length})</h2>
${stuck}
<h2>Disk</h2>
<p>Minerva never deletes workspaces (AD-4); it records a cleanup ledger entry and leaves deletion to an external system.</p>
<table>${rows([
    ["workspaces on disk", `${r.disk.workspaces_on_disk} of ${r.runs.total}`],
    ["workspace bytes", formatBytes(r.disk.workspace_bytes)],
    ["ledger entries", r.disk.ledger_entries],
    ["signalled, not yet cleaned", r.disk.ledger_unconsumed.length],
    ["finished runs with a workspace but no ledger entry", r.disk.terminal_without_ledger.length],
  ])}</table>
</body></html>
`;
}
