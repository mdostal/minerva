// pantheon-adapter.ts -- Minerva's own Pantheon adapter for a parked `minerva-plan` run (PANT-705,
// story s7-minerva-pantheon-park-resume-adapter). Minerva implements it; Pantheon only hosts the
// generic feed routes and switches the adapter on through its plugin lifecycle.
//
//   enable  The adapter runs only when a core-api URL is configured AND Pantheon's plugin registry
//           reports the `minerva` plugin enabled (`GET /api/plugins/minerva`, which the core
//           lifecycle's `plugin:enable` / `plugin:disable` flip). No core-api URL, a 404, a disabled
//           entry or an unreachable core-api all leave Minerva standalone: parking is unchanged.
//           MINERVA_PANTHEON_ADAPTER=on|off overrides the lookup for one host.
//   raise   When a plan parks (bin/minerva-plan exit 2), the run's pending questions go to
//           `POST /api/feed/questions` on the run's OWN ticket with
//           `run_ref { runner: "minerva-plan", run_id }`. The ticket carries the run id, so no
//           local binding file is needed: any instance can find the run from the ticket.
//   resume  On redispatch (`minerva-plan --ticket` again), ONE read of the ticket's question state.
//           Nothing raised for this runner -> plan fresh. Raised but not submitted -> still waiting,
//           no new run. Submitted -> stage every answer on the run (stageAnswers) and resume it once
//           through Minerva's own submit (submitStaged). A run that is no longer waiting was already
//           resumed by another process, and nothing is driven twice.
//
// Where the resumed run comes from:
//   - this host's MINERVA_HOME has the run and its park was pushed: submitStaged resumes from the
//     park bundle (clone + lease tag, git side effects on);
//   - this host has the run and its park was NOT pushed (git side effects off, the Pantheon
//     default): the workspace is still here, so the park marker is dropped and the run resumes in
//     place;
//   - this host does not have the run: the park bundle (`bundle`, else $MINERVA_HOME/parked/<run>)
//     gets the answers in its questions.yaml and submitStaged resumes from it.
//
// Seeds: the adapter talks to `GET /api/plugins/minerva`, `POST /api/feed/questions` and
// `GET /api/feed/questions` only. It never calls `/api/events/decisions`, Consus or Multica, so an
// answer cannot open a planning seed. Feed qids are `<run_id>/<question id>`, unique per run.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MinervaError } from "./errors.ts";
import { httpFeedClient, type FeedClient, type FeedQuestion } from "./hive-feed-bridge.ts";
import { stageAnswers, submitStaged } from "./kickoff-engine.ts";
import { withOperatorToken } from "./operator-token.ts";
import { resolvePantheonCoreApiUrl } from "./pantheon-core-api.ts";
import { defaultParkDir } from "./park.ts";
import { readResumeBundle } from "./resume-workspace.ts";
import { isUuidShaped, mutateRunRecord, readRunRecord, type Channel, type Question, type RunRecord } from "./run-manager.ts";
import { serializeQuestions, type AnswerValue } from "./staged-input.ts";

export const PLAN_RUNNER = "minerva-plan";
export const PLAN_RAISED_BY = "minerva:plan";
export const PANTHEON_PLUGIN_ID = "minerva";
export const ADAPTER_VAR = "MINERVA_PANTHEON_ADAPTER";
const STAGED_BY = "pantheon-feed";

// --- Enablement --------------------------------------------------------------------------------

export interface AdapterStatus {
  enabled: boolean;
  reason: string;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export async function pantheonAdapterStatus(options: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  headers?: () => Promise<Record<string, string>>;
} = {}): Promise<AdapterStatus> {
  const env = options.env ?? process.env;
  const base = resolvePantheonCoreApiUrl(env)?.replace(/\/+$/, "");
  if (!base) return { enabled: false, reason: "no Pantheon core-api URL configured (standalone)" };
  const override = env[ADAPTER_VAR]?.trim().toLowerCase();
  if (override === "off") return { enabled: false, reason: `${ADAPTER_VAR}=off` };
  if (override === "on") return { enabled: true, reason: `${ADAPTER_VAR}=on` };
  if (override) return { enabled: false, reason: `${ADAPTER_VAR} must be on or off, got ${JSON.stringify(env[ADAPTER_VAR])}` };

  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const headers = options.headers ?? (() => withOperatorToken({}));
  const path = `/api/plugins/${PANTHEON_PLUGIN_ID}`;
  try {
    const res = await fetchImpl(`${base}${path}`, { method: "GET", headers: await headers() });
    if (res.status === 404) return { enabled: false, reason: `Pantheon has no "${PANTHEON_PLUGIN_ID}" plugin registered` };
    if (!res.ok) return { enabled: false, reason: `core-api GET ${path} answered HTTP ${res.status}` };
    const body = JSON.parse(await res.text()) as { enabled?: unknown };
    return body.enabled === true
      ? { enabled: true, reason: `Pantheon plugin "${PANTHEON_PLUGIN_ID}" is enabled` }
      : { enabled: false, reason: `Pantheon plugin "${PANTHEON_PLUGIN_ID}" is disabled` };
  } catch (e) {
    return { enabled: false, reason: `core-api GET ${path} failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// --- Raise -------------------------------------------------------------------------------------

export function planFeedQid(runId: string, questionId: string): string {
  return `${runId}/${questionId}`;
}

const FEED_KINDS = new Set(["single-select", "multi-select", "free-text"]);

/**
 * Run question -> feed question: qid -> `<run_id>/<id>`; text, kind and options as they are. A
 * question the run marks optional still needs an answer, because the feed's submit wants every
 * question answered, so its context says so.
 */
export function toPlanFeedQuestion(runId: string, question: Question): FeedQuestion {
  const context = [
    `Asked by Minerva while planning (run ${runId}, ${question.channel} channel).`,
    question.reason ? `Why: ${question.reason}` : null,
    question.required === false ? "Optional for the plan; the feed still needs an answer to submit." : null,
    question.kind === "multi-select" ? "Multi-select: answer with a JSON array of option labels." : null,
  ].filter(Boolean).join(" ");
  return {
    qid: planFeedQid(runId, question.id),
    text: question.text,
    kind: question.kind && FEED_KINDS.has(question.kind) ? question.kind : "free-text",
    ...(question.options && question.options.length ? { options: question.options } : {}),
    context,
  };
}

export async function raiseParkedQuestions(params: {
  ticketId: string;
  runId: string;
  questions: Question[];
  client?: FeedClient;
}): Promise<{ ticket_id: string; qids: string[] }> {
  const pending = params.questions.filter((q) => q.status === "pending");
  if (pending.length === 0) throw new MinervaError("VALIDATION_FAILED", `Run ${params.runId} has no pending questions to raise`);
  const client = params.client ?? httpFeedClient();
  return client.raiseQuestions({
    ticket_id: params.ticketId,
    raised_by: PLAN_RAISED_BY,
    questions: pending.map((q) => toPlanFeedQuestion(params.runId, q)),
    run_ref: { runner: PLAN_RUNNER, run_id: params.runId },
  });
}

// --- Resume ------------------------------------------------------------------------------------

export type FeedResume =
  /** No question set raised by minerva-plan on this ticket: plan it fresh. */
  | { action: "none" }
  /** Raised, not submitted yet. Nothing ran. */
  | { action: "waiting"; run_id: string; qids: string[] }
  /** The run is waiting on questions the ticket does not hold (a re-park that was never raised). */
  | { action: "reraise"; run_id: string }
  /** The run was already resumed (by this or another process); nothing ran now. */
  | { action: "already_resumed"; run_id: string; status: string }
  /** Answers staged and the run resumed once; `status` is where it ended up. */
  | { action: "resumed"; run_id: string; status: string; answered: string[] };

/** A feed answer (always text) -> the run question's answer shape. */
export function toRunAnswer(question: Question, answer: string): AnswerValue {
  if (question.kind !== "multi-select") return answer;
  try {
    const parsed = JSON.parse(answer);
    if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string")) return parsed;
  } catch {
    // Not JSON: a single label.
  }
  return [answer];
}

function localRecord(runId: string): RunRecord | null {
  try {
    return readRunRecord(runId);
  } catch (error) {
    if (error instanceof MinervaError && error.code === "NOT_FOUND") return null;
    throw error;
  }
}

function isConcurrentResume(error: unknown): boolean {
  return error instanceof MinervaError && (error.code === "NOT_READY" || /is (?:complete|in_progress|aborted)|claimed/.test(error.message));
}

export async function resumeFromFeed(params: {
  ticketId: string;
  client?: FeedClient;
  /** A park bundle directory, for a run this host's MINERVA_HOME does not have. */
  bundle?: string;
}): Promise<FeedResume> {
  const client = params.client ?? httpFeedClient();
  const state = await client.questionState(params.ticketId, PLAN_RUNNER);
  if (!state || !state.run_id) return { action: "none" };
  const runId = state.run_id;
  if (!isUuidShaped(runId)) {
    throw new MinervaError("VALIDATION_FAILED", `Ticket ${params.ticketId} names run ${JSON.stringify(runId)}, not a Minerva run id`);
  }

  const local = localRecord(runId);
  let bundleDir: string | null = null;
  let record: RunRecord;
  if (local) {
    record = local;
  } else {
    bundleDir = params.bundle ?? defaultParkDir(runId);
    if (!existsSync(join(bundleDir, "run.yaml"))) {
      throw new MinervaError(
        "NOT_FOUND",
        `Run ${runId} (ticket ${params.ticketId}) is not in this MINERVA_HOME and has no park bundle at ${bundleDir}. ` +
          `Resume it on the host that parked it, share MINERVA_HOME, or pass the bundle directory.`,
      );
    }
    record = readResumeBundle({ bundle: bundleDir }).record;
  }

  if (record.status !== "waiting_on_human") return { action: "already_resumed", run_id: runId, status: record.status };
  const pending = record.questions.filter((q) => q.status === "pending");
  const raised = new Set(state.qids);
  if (pending.length === 0 || !pending.every((q) => raised.has(planFeedQid(runId, q.id)))) {
    return { action: "reraise", run_id: runId };
  }
  if (!state.submitted) return { action: "waiting", run_id: runId, qids: state.qids };

  const values = new Map<string, AnswerValue>();
  for (const question of pending) {
    const answer = state.answers[planFeedQid(runId, question.id)];
    if (answer === undefined) {
      throw new MinervaError("VALIDATION_FAILED", `Ticket ${params.ticketId} was submitted without an answer for ${question.id}`);
    }
    values.set(question.id, toRunAnswer(question, answer));
  }

  try {
    if (bundleDir) {
      // Another host's run: the bundle's questions.yaml is the staging file submitStaged reads.
      writeFileSync(join(bundleDir, "questions.yaml"), serializeQuestions(record, values));
      await submitStaged({ bundle: bundleDir });
    } else {
      if (record.park && record.park.pushed === false) {
        // Parked without a push (git side effects off): the bundle cannot be cloned anywhere, but
        // the workspace is still on this host, so the run resumes in place.
        mutateRunRecord(runId, (current) => (current.park ? { park: undefined } : null));
      }
      const byChannel = new Map<Channel, { question_id: string; answer: AnswerValue }[]>();
      for (const question of pending) {
        const list = byChannel.get(question.channel) ?? [];
        list.push({ question_id: question.id, answer: values.get(question.id)! });
        byChannel.set(question.channel, list);
      }
      for (const [channel, answers] of byChannel) stageAnswers({ run_id: runId, channel, answers, actor: STAGED_BY });
      await submitStaged({ run_id: runId });
    }
  } catch (error) {
    // Another process won the resume between our read and our submit.
    const now = localRecord(runId);
    if (now && now.status !== "waiting_on_human" && isConcurrentResume(error)) {
      return { action: "already_resumed", run_id: runId, status: now.status };
    }
    throw error;
  }

  const after = readRunRecord(runId);
  return { action: "resumed", run_id: runId, status: after.status, answered: [...values.keys()] };
}
