// run-events.ts — the one terminal-run event Minerva pushes to Pantheon core-api (PANT-2086).
//
// When a run reaches a terminal status (complete or aborted), Minerva POSTs one event carrying the
// run's KPIs to core-api's `POST /api/gods/minerva/run-events` (pantheon-v2 PANT-2085,
// core/api/god-run-events.ts). core-api puts it on its event bus and its Argus subscriber forwards
// it to Argus. Minerva never talks to Argus directly, and nothing polls (PANT-908 Q3).
//
// Fire-and-forget: the POST is made once, with a timeout and no retry. A failure is logged and
// recorded on the run record as `run_event`, and never changes the run's outcome. It is a no-op
// when no core-api URL is configured (standalone use, see pantheon-core-api.ts) or when
// MINERVA_RUN_EVENTS=off.
//
// The transition paths are synchronous, and the CLI is a fresh process per call that exits as soon
// as the method returns. So pushRunEvent starts the POST and tracks it, and the async entry points
// (dispatch, runHeadlessPlan, the CLI's resume) call settleRunEvents() before they return, which
// waits for in-flight POSTs (each bounded by its own timeout).

import { resolvePantheonCoreApiUrl } from "./pantheon-core-api.ts";
import { withOperatorToken } from "./operator-token.ts";
import { mutateRunRecord, readRunRecord, type RunEventResult, type RunRecord } from "./run-manager.ts";

export const RUN_EVENT_GOD = "minerva";
export const RUN_EVENT_SCHEMA_VERSION = 1;
export const RUN_EVENTS_SWITCH_VAR = "MINERVA_RUN_EVENTS";
const POST_TIMEOUT_MS = 5_000;
// core-api's own bounds (god-run-events.ts): a duration over a week is rejected as a client bug.
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_COUNT = 100_000;

export type RunEventStatus = "completed" | "failed" | "cancelled" | "timed_out";

export interface RunEventBody {
  schema_version: typeof RUN_EVENT_SCHEMA_VERSION;
  god: typeof RUN_EVENT_GOD;
  run_id: string;
  status: RunEventStatus;
  duration_ms: number;
  questions: number;
  escalations: number;
  kpis: Record<string, number>;
}

type RunEventFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;

let _fetch: RunEventFetch = (url, init) => globalThis.fetch(url, init);

/** Test-only: replace the HTTP call. Returns the previous one so a test can restore it. */
export function __setRunEventFetchForTest(fn: RunEventFetch): RunEventFetch {
  const prev = _fetch;
  _fetch = fn;
  return prev;
}

const pending = new Set<Promise<void>>();

function count(n: number | undefined): number {
  return Number.isFinite(n) ? Math.min(MAX_COUNT, Math.max(0, Math.trunc(n!))) : 0;
}

// Minerva's "aborted" is abortRun: an explicit stop, or the startRun cleanup of a first turn that
// threw. Both end the run without a spec, which the v1 contract calls "cancelled".
export function buildRunEvent(record: RunRecord): RunEventBody {
  const m = record.metrics;
  const elapsed = m?.elapsed_ms ?? Math.max(0, Date.now() - Date.parse(m?.started_at ?? record.created_at));
  const duration = Number.isFinite(elapsed) ? Math.min(MAX_DURATION_MS, Math.max(0, Math.trunc(elapsed))) : 0;
  // The per-run numbers getMetrics aggregates (metrics-summary.ts), one KPI each.
  const kpis: Record<string, number> = {
    turns: count(m?.turns),
    escalations: count(m?.escalations),
    auto_resolutions: count(m?.auto_resolutions),
  };
  if (record.status === "complete") kpis.time_to_spec_ms = duration;
  return {
    schema_version: RUN_EVENT_SCHEMA_VERSION,
    god: RUN_EVENT_GOD,
    run_id: record.run_id,
    status: record.status === "complete" ? "completed" : "cancelled",
    duration_ms: duration,
    questions: count(record.questions.length),
    escalations: count(m?.escalations),
    kpis,
  };
}

function recordResult(runId: string, result: RunEventResult): void {
  try {
    mutateRunRecord(runId, () => ({ run_event: result }));
  } catch (e) {
    console.warn(`minerva: could not record run event result for ${runId}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function post(base: string, record: RunRecord): Promise<void> {
  const url = `${base.replace(/\/+$/, "")}/api/gods/${RUN_EVENT_GOD}/run-events`;
  let result: RunEventResult;
  try {
    const res = await _fetch(url, {
      method: "POST",
      headers: await withOperatorToken({ "content-type": "application/json" }),
      body: JSON.stringify(buildRunEvent(record)),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    result = res.ok
      ? { sent: true, at: new Date().toISOString(), http_status: res.status }
      : { sent: false, at: new Date().toISOString(), http_status: res.status, error: `HTTP ${res.status}` };
  } catch (e) {
    result = { sent: false, at: new Date().toISOString(), error: e instanceof Error ? e.message : String(e) };
  }
  if (!result.sent) {
    console.warn(`minerva: run event for ${record.run_id} not delivered to core-api (${result.error}); the run is unaffected`);
  }
  recordResult(record.run_id, result);
}

/**
 * Push the run's terminal event to core-api. Call once, right after the run's terminal
 * transition. Never throws and never awaits the POST; see settleRunEvents.
 */
export function pushRunEvent(runId: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env[RUN_EVENTS_SWITCH_VAR]?.trim().toLowerCase() === "off") return;
  const base = resolvePantheonCoreApiUrl(env);
  if (!base) return;
  let record: RunRecord;
  try {
    record = readRunRecord(runId);
  } catch (e) {
    console.warn(`minerva: run event for ${runId} skipped: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const p = post(base, record).catch(() => {});
  pending.add(p);
  void p.finally(() => pending.delete(p));
}

/** Wait for every in-flight run event POST. Each is bounded by its own timeout; never rejects. */
export async function settleRunEvents(): Promise<void> {
  while (pending.size > 0) await Promise.all([...pending]);
}
