import { MinervaError, type ErrorCode } from "./errors.ts";
import { HeimdallRouteError } from "./driver.ts";
import { capabilities } from "./capabilities.ts";
import { getRunStatus, listRuns, isUuidShaped } from "./run-manager.ts";
import { startRun, getQuestions, submitAnswers, stageAnswer, stageAnswers, stageEdit, submitStaged, resumeRun, resumeOnCause, retractQuestion } from "./kickoff-engine.ts";
import { listPending, parkRun } from "./park.ts";
import { getOutput } from "./output-emitter.ts";
import { abortRun } from "./cleanup-ledger.ts";
import { getMetrics } from "./metrics-summary.ts";
import { startHiveBridge, resumeHiveBridge } from "./hive-feed-bridge.ts";
import { settleRunEvents } from "./run-events.ts";

export interface Envelope {
  method: string;
  params?: Record<string, unknown>;
}

export type Handler = (
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export type Response =
  | { result: Record<string, unknown> }
  | { error: { code: ErrorCode; message: string; retry_after_ms: null } };

// Method registry — full API contract per docs/architecture.md. Anything not registered falls
// through to UNKNOWN_METHOD.
const handlers: Record<string, Handler> = {
  capabilities,
  startRun,
  getRunStatus,
  listRuns,
  getQuestions,
  submitAnswers,
  parkRun: (params) => ({ ...parkRun(params) }),
  stageAnswer,
  stageAnswers,
  stageEdit,
  submitStaged,
  retractQuestion,
  resumeRun,
  resumeOnCause,
  listPending,
  getOutput,
  abortRun,
  getMetrics,
  startHiveBridge: (params) => startHiveBridge(params),
  resumeHiveBridge: (params) => resumeHiveBridge(params),
};

// The registered method names, for docs-contract.test.ts (every one must be documented in
// mkdocs_docs/abi-reference.md, and nothing else may be).
export function registeredMethods(): string[] {
  return Object.keys(handlers);
}

// validate-run-id-uuid-shape story: the methods whose params carry a run_id that eventually
// reaches run-manager.ts's runDir()/runRecordPath() path-join. Every one of these is guarded
// here, at the ABI boundary, BEFORE the handler (and therefore run-manager.ts) is ever reached --
// never inside run-manager.ts itself (see run-manager.ts's isUuidShaped doc comment for why).
const RUN_ID_METHODS = new Set(["getRunStatus", "getQuestions", "submitAnswers", "resumeOnCause", "getOutput", "abortRun", "parkRun", "stageAnswer", "stageAnswers", "stageEdit", "retractQuestion"]);

function isValidEnvelope(req: unknown): req is Envelope {
  return (
    typeof req === "object" &&
    req !== null &&
    typeof (req as Record<string, unknown>).method === "string"
  );
}

export async function dispatch(req: unknown): Promise<Response> {
  if (!isValidEnvelope(req)) {
    return {
      error: {
        code: "VALIDATION_FAILED",
        message: "Request must be {method: string, params?: object}",
        retry_after_ms: null,
      },
    };
  }

  if (!Object.hasOwn(handlers, req.method)) {
    return {
      error: {
        code: "UNKNOWN_METHOD",
        message: `Unknown method: ${req.method}`,
        retry_after_ms: null,
      },
    };
  }

  const params = req.params ?? {};
  const targetsBundle = req.method === "resumeRun" || req.method === "submitStaged";
  if ((RUN_ID_METHODS.has(req.method) || (targetsBundle && params.bundle === undefined)) && !isUuidShaped(params.run_id)) {
    return {
      error: {
        code: "VALIDATION_FAILED",
        message: "run_id must be a valid UUID",
        retry_after_ms: null,
      },
    };
  }

  try {
    const result = await handlers[req.method]!(params);
    return { result };
  } catch (e) {
    if (e instanceof MinervaError) {
      return { error: { code: e.code, message: e.message, retry_after_ms: null } };
    }
    // add-upstream-error-code: a HeimdallRouteError means the method WAS correctly dispatched --
    // its handler failed against an internal/upstream dependency (Heimdall routing), not because
    // the method doesn't exist. Map it to its own code instead of the blanket UNKNOWN_METHOD
    // below, which is reserved for genuinely-uncaught, unexpected exceptions (conservative blast
    // radius -- see the genuine "no such method" branch above, which this does not touch).
    if (e instanceof HeimdallRouteError) {
      return { error: { code: "UPSTREAM_ERROR", message: e.message, retry_after_ms: null } };
    }
    return {
      error: {
        code: "UNKNOWN_METHOD",
        message: e instanceof Error ? e.message : String(e),
        retry_after_ms: null,
      },
    };
  } finally {
    // A terminal transition in this call may have started a run event POST (run-events.ts). The CLI
    // exits as soon as this returns, so let it finish first; bounded by its timeout, never throws.
    await settleRunEvents();
  }
}
