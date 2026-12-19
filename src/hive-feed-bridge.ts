// hive-feed-bridge.ts -- plugin-hive question envelopes <-> Pantheon's feed (PANT-1255, story
// p3-05-hive-envelope-bridge). Host decision PANT-1259: option (a), Minerva's ForkedHiveDriver.
//
// What it does, end to end:
//
//   1. park   A hive skill runs headless (ForkedHiveDriver.invokeSkill) and stops after writing a
//             `status: pending` envelope under .pHive/questions/. The bridge posts that envelope's
//             unanswered questions to core-api `POST /api/feed/questions` on the run's ticket,
//             with `run_ref { runner: "minerva-hive", run_id: <envelope id> }`, and writes a
//             binding file so a later process knows which envelope the ticket is waiting on.
//             Nothing keeps running while the question waits.
//   2. answer Any active answer surface (Consus, lavish, MCP...) answers and submits the question
//             ticket through core-api's own routes. Submitting moves the ticket back to `todo`, so
//             the board re-runs the ticket's agent: that is the push. The bridge never polls.
//   3. resume The re-run calls `resume`. ONE read of the ticket's question state; if submitted,
//             write each `answer` (and `status: answered` once the closure invariant holds) back
//             onto the envelope, then re-invoke the ORIGINAL skill prompt exactly once. The skill
//             continues from its own on-disk state (no provider session). If it parks again, the
//             bridge raises the next envelope on the same ticket (park_epoch + 1).
//
// Exactly once: the binding records `resumed` (the claim) BEFORE the skill is re-invoked, and a
// resume holds an O_EXCL lock for its whole run. A repeat resume for the same park returns
// `already_resumed` and invokes nothing. The cost of claim-before-invoke is the usual one: a crash
// between the claim and the end of the skill turn leaves the park claimed, which an operator sees as
// a ticket that never re-parked (`minerva hive-bridge status`), not as a skill run twice.
//
// Security posture (PANT-1258, pantheon-v2 docs/decisions/resume-security-posture.md): an envelope
// answer only DELIVERS an answer to a run that is already waiting, so this is the
// `caller-authorization` posture. The answer surfaces authenticate to core-api; the bridge itself
// only reads the submitted answers back with Minerva's caller token (operator-token.ts).
//
// Seeds: the bridge talks to exactly two core-api routes, `POST /api/feed/questions` and
// `GET /api/feed/questions`. It never calls `/api/events/decisions`, Consus, Multica or the seed
// repo, so an answer cannot create a planning seed (the decision-bridge seed defect, PANT-695).
// Feed qids are namespaced `<envelope id>/<qid>`, unique per park, so a Consus decision echo of
// one of them matches this open question ticket and is dropped by core-api's PANT-695 guard
// instead of opening a decision thread.
//
// Upstream: the question protocol lives in firefly-events/hive-workshop `develop`, not in the
// plugin-hive release mirror, and an untracked `question_gateway.py` stub with a per-question JSON
// format is NOT the protocol. This module reads only the envelope format envelope-detection.ts
// parses (hive/references/question-envelope-schema.md).

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { listEnvelopes, DEFAULT_QUESTIONS_DIR, type Envelope, type EnvelopeQuestion } from "./envelope-detection.ts";
import { ForkedHiveDriver, writeAnswersOntoEnvelope } from "./driver.ts";
import { MinervaError } from "./errors.ts";
import { withOperatorToken } from "./operator-token.ts";
import { resolvePantheonCoreApiUrl, PANTHEON_CORE_API_URL_MISSING } from "./pantheon-core-api.ts";

export const HIVE_BRIDGE_RUNNER = "minerva-hive";
export const HIVE_BRIDGE_RAISED_BY = "minerva:hive-feed-bridge";
export const BINDING_SCHEMA = "minerva:hive-feed-bridge/v1";
/** Workspace-relative directory holding one binding file per ticket. */
export const BINDING_DIR = ".minerva/hive-feed-bridge";

// --- Feed client -----------------------------------------------------------------------------

/** One question as `POST /api/feed/questions` takes it (pantheon-v2 core/api/feed.ts). */
export interface FeedQuestion {
  qid: string;
  text: string;
  kind: string;
  options?: string[];
  context?: string;
}

export interface RaiseQuestionsBody {
  ticket_id: string;
  raised_by: string;
  questions: FeedQuestion[];
  run_ref: { runner: string; run_id: string };
}

/** What the bridge needs to know about a question ticket. */
export interface FeedQuestionState {
  ticket_id: string;
  run_id: string | null;
  qids: string[];
  /** qid -> recorded answer text. */
  answers: Record<string, string>;
  submitted: boolean;
  submitted_at: string | null;
}

export interface FeedClient {
  raiseQuestions(body: RaiseQuestionsBody): Promise<{ ticket_id: string; qids: string[] }>;
  /** The ticket's question state, or null when core-api lists no question ticket by that id. */
  questionState(ticketId: string, runner: string): Promise<FeedQuestionState | null>;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

interface QuestionView {
  ticket_id: string;
  identifier?: string | null;
  run_ref?: { runner?: string; run_id?: string } | null;
  questions?: { qid: string }[];
  partials?: Record<string, { answer?: unknown }>;
  submitted_at?: string | null;
}

/**
 * The core-api client. Reads use the same caller token as writes. `submitted` comes from the
 * view's `submitted_at` when core-api reports it, else from the ticket having dropped out of the
 * `status=pending` list -- and in both cases only once every posted qid has an answer, so a core-api
 * that kept an earlier park's submit flag can never make a fresh park look answered.
 */
export function httpFeedClient(options: { baseUrl?: string; fetchImpl?: FetchLike; headers?: () => Promise<Record<string, string>> } = {}): FeedClient {
  const base = (options.baseUrl ?? resolvePantheonCoreApiUrl() ?? "").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const headers = options.headers ?? (() => withOperatorToken({ "content-type": "application/json" }));
  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    if (!base) throw new MinervaError("VALIDATION_FAILED", PANTHEON_CORE_API_URL_MISSING);
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: await headers(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`core-api ${method} ${path} answered HTTP ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  };
  const list = async (runner: string, pending: boolean): Promise<QuestionView[]> => {
    const query = `surface=${encodeURIComponent(runner)}${pending ? "&status=pending" : ""}`;
    const body = (await call("GET", `/api/feed/questions?${query}`)) as { questions?: QuestionView[] };
    return Array.isArray(body.questions) ? body.questions : [];
  };
  return {
    async raiseQuestions(body) {
      const res = (await call("POST", "/api/feed/questions", body)) as { ticket_id?: string; qids?: string[] };
      return { ticket_id: res.ticket_id ?? body.ticket_id, qids: res.qids ?? body.questions.map((q) => q.qid) };
    },
    async questionState(ticketId, runner) {
      const matches = (v: QuestionView) => v.ticket_id === ticketId || v.identifier === ticketId;
      const view = (await list(runner, false)).find(matches);
      if (!view) return null;
      const qids = (view.questions ?? []).map((q) => q.qid);
      const answers: Record<string, string> = {};
      for (const [qid, record] of Object.entries(view.partials ?? {})) {
        if (typeof record?.answer === "string") answers[qid] = record.answer;
      }
      const complete = qids.length > 0 && qids.every((qid) => qid in answers);
      let submittedAt: string | null = typeof view.submitted_at === "string" && view.submitted_at ? view.submitted_at : null;
      let submitted: boolean;
      if ("submitted_at" in view) submitted = submittedAt !== null;
      else submitted = !(await list(runner, true)).some(matches);
      if (!complete) {
        submitted = false;
        submittedAt = null;
      }
      return { ticket_id: view.ticket_id, run_id: view.run_ref?.run_id ?? null, qids, answers, submitted, submitted_at: submittedAt };
    },
  };
}

// --- Binding (the bridge's own durable record of a park) -------------------------------------

export interface BridgeBinding {
  schema: typeof BINDING_SCHEMA;
  ticket_id: string;
  questions_dir: string;
  /** The ORIGINAL skill-invocation prompt, re-issued verbatim on resume. */
  skill_prompt: string;
  /**
   * PANT-2120: the id every invocation of this skill run is given as HIVE_RUN_ID, so the skill
   * can skip phases this run already finished. Minted when the skill starts; absent on bindings
   * written before PANT-2120 (their resumes run without HIVE_RUN_ID, as before).
   */
  skill_run_id?: string;
  /** Increases by one each time this ticket parks on a new envelope. */
  park_epoch: number;
  /** The envelope this park waits on; null once the skill finished with nothing pending. */
  envelope: { id: string; path: string; skill: string; phase: string } | null;
  /** feed qid -> envelope qid, for the questions posted for this park. */
  qids: Record<string, string>;
  raised_at: string | null;
  /** The claim: set before the skill is re-invoked for this park. */
  resumed: { park_epoch: number; submitted_at: string | null; at: string } | null;
  completed_at: string | null;
}

function safeTicket(ticketId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(ticketId)) {
    throw new MinervaError("VALIDATION_FAILED", `ticket_id must be a ticket id or identifier, got ${JSON.stringify(ticketId)}`);
  }
  return ticketId;
}

export function bindingPath(cwd: string, ticketId: string): string {
  return join(cwd, BINDING_DIR, `${safeTicket(ticketId)}.json`);
}

export function readBinding(cwd: string, ticketId: string): BridgeBinding | null {
  const path = bindingPath(cwd, ticketId);
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as BridgeBinding;
  if (parsed?.schema !== BINDING_SCHEMA) throw new Error(`${path} is not a ${BINDING_SCHEMA} binding`);
  return parsed;
}

function writeBinding(cwd: string, binding: BridgeBinding): void {
  const path = bindingPath(cwd, binding.ticket_id);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(binding, null, 2) + "\n");
  renameSync(tmp, path);
}

/** Holds an exclusive per-ticket lock for `fn`, or returns null when another process holds it. */
async function withLock<T>(cwd: string, ticketId: string, fn: () => Promise<T>): Promise<T | null> {
  const lock = `${bindingPath(cwd, ticketId)}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  let fd: number;
  try {
    fd = openSync(lock, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  }
  try {
    writeFileSync(fd, `${process.pid}\n`);
    return await fn();
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

// --- Mapping ---------------------------------------------------------------------------------

/** The feed qid for an envelope question: unique per envelope, so per park. */
export function feedQid(envelopeId: string, qid: string): string {
  return `${envelopeId}/${qid}`;
}

const FEED_KINDS = new Set(["single-select", "multi-select", "free-text"]);

/**
 * Envelope question -> feed question. Field by field:
 *   qid -> `<envelope id>/<qid>`; text -> text; kind -> kind; options -> options (dropped when null).
 *   required -> no feed field: the feed's submit needs EVERY question answered, so an optional
 *     envelope question is posted with "(optional)" in its context and must still get an answer.
 *   envelope skill/phase/provenance -> `context` text and the raise comment (run_ref), no field.
 *   deadline/renewal_count -> no home in the feed; the envelope keeps them and the gateway enforces them.
 */
export function toFeedQuestion(envelope: Envelope, question: EnvelopeQuestion): FeedQuestion {
  const context = [
    `Asked by plugin-hive skill \`${envelope.skill}\`, phase \`${envelope.phase}\` (envelope ${envelope.id}).`,
    question.required ? null : "Optional in the skill; the feed still needs an answer to submit.",
    question.kind === "multi-select" ? "Multi-select: answer with a JSON array of option labels." : null,
  ].filter(Boolean).join(" ");
  return {
    qid: feedQid(envelope.id, question.qid),
    text: question.text,
    kind: FEED_KINDS.has(question.kind) ? question.kind : "free-text",
    ...(question.options && question.options.length ? { options: question.options } : {}),
    context,
  };
}

/** A feed answer (always text) -> the envelope's answer shape. */
export function toEnvelopeAnswer(question: EnvelopeQuestion | undefined, answer: string): string | string[] {
  if (question?.kind !== "multi-select") return answer;
  try {
    const parsed = JSON.parse(answer);
    if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string")) return parsed;
  } catch {
    // Not JSON: a single label.
  }
  return [answer];
}

// --- The bridge ------------------------------------------------------------------------------

/** The one driver capability the bridge needs: a stateless skill turn. ForkedHiveDriver has it. */
export interface SkillInvoker {
  invokeSkill(cwd: string, skillPrompt: string, runId?: string): Promise<unknown>;
}

export interface BridgeDeps {
  feed: FeedClient;
  invoker: SkillInvoker;
  now?: () => Date;
}

export interface BridgeTarget {
  cwd: string;
  ticket_id: string;
  questions_dir?: string;
}

export type ParkOutcome =
  | { outcome: "parked"; ticket_id: string; park_epoch: number; envelope_id: string; qids: string[] }
  | { outcome: "already_parked"; ticket_id: string; park_epoch: number; envelope_id: string; qids: string[] }
  | { outcome: "complete"; ticket_id: string; park_epoch: number };

export type ResumeOutcome =
  | ParkOutcome
  | { outcome: "waiting"; ticket_id: string; park_epoch: number; open_qids: string[] }
  | { outcome: "already_resumed"; ticket_id: string; park_epoch: number }
  | { outcome: "stale_handle"; ticket_id: string; park_epoch: number; reason: string }
  | { outcome: "refused"; ticket_id: string; park_epoch: number; problems: string[] }
  | { outcome: "claimed"; ticket_id: string };

function pendingEnvelope(cwd: string, questionsDir: string): Envelope | undefined {
  return listEnvelopes(cwd, questionsDir).find((e) => e.status === "pending");
}

/**
 * Raises the workspace's pending envelope on the ticket, or records that the skill finished.
 * Idempotent: an envelope already raised for this ticket is not posted again.
 */
export async function parkPendingEnvelope(
  target: BridgeTarget & { skill_prompt: string; skill_run_id?: string },
  deps: BridgeDeps,
): Promise<ParkOutcome> {
  const questionsDir = target.questions_dir ?? DEFAULT_QUESTIONS_DIR;
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const prior = readBinding(target.cwd, target.ticket_id);
  const envelope = pendingEnvelope(target.cwd, questionsDir);
  const epoch = prior?.park_epoch ?? 0;

  if (!envelope) {
    writeBinding(target.cwd, {
      schema: BINDING_SCHEMA,
      ticket_id: target.ticket_id,
      questions_dir: questionsDir,
      skill_prompt: target.skill_prompt,
      ...(target.skill_run_id ? { skill_run_id: target.skill_run_id } : {}),
      park_epoch: epoch,
      envelope: null,
      qids: {},
      raised_at: prior?.raised_at ?? null,
      resumed: prior?.resumed ?? null,
      completed_at: now,
    });
    return { outcome: "complete", ticket_id: target.ticket_id, park_epoch: epoch };
  }

  if (prior?.envelope?.id === envelope.id && prior.resumed?.park_epoch !== prior.park_epoch) {
    return {
      outcome: "already_parked",
      ticket_id: target.ticket_id,
      park_epoch: prior.park_epoch,
      envelope_id: envelope.id,
      qids: Object.keys(prior.qids),
    };
  }

  const unanswered = envelope.questions.filter((q) => q.answer === null);
  if (unanswered.length === 0) {
    throw new Error(`envelope ${envelope.id} is pending but every question already has an answer`);
  }
  const questions = unanswered.map((q) => toFeedQuestion(envelope, q));
  const parkEpoch = prior ? prior.park_epoch + 1 : 1;
  await deps.feed.raiseQuestions({
    ticket_id: target.ticket_id,
    raised_by: HIVE_BRIDGE_RAISED_BY,
    questions,
    run_ref: { runner: HIVE_BRIDGE_RUNNER, run_id: envelope.id },
  });
  writeBinding(target.cwd, {
    schema: BINDING_SCHEMA,
    ticket_id: target.ticket_id,
    questions_dir: questionsDir,
    skill_prompt: target.skill_prompt,
    ...(target.skill_run_id ? { skill_run_id: target.skill_run_id } : {}),
    park_epoch: parkEpoch,
    envelope: { id: envelope.id, path: envelope.path, skill: envelope.skill, phase: envelope.phase },
    qids: Object.fromEntries(unanswered.map((q) => [feedQid(envelope.id, q.qid), q.qid])),
    raised_at: now,
    resumed: null,
    completed_at: null,
  });
  return { outcome: "parked", ticket_id: target.ticket_id, park_epoch: parkEpoch, envelope_id: envelope.id, qids: questions.map((q) => q.qid) };
}

/** Runs the skill once from its prompt, then parks on whatever envelope it left (or completes). */
export async function startBridgedSkill(
  target: BridgeTarget & { skill_prompt: string },
  deps: BridgeDeps,
): Promise<ParkOutcome | { outcome: "claimed"; ticket_id: string }> {
  const result = await withLock(target.cwd, target.ticket_id, async () => {
    const prior = readBinding(target.cwd, target.ticket_id);
    if (prior?.envelope && prior.resumed?.park_epoch !== prior.park_epoch) {
      // Already parked on a question: starting again would run the skill past an unanswered park.
      return parkPendingEnvelope({
        ...target,
        questions_dir: target.questions_dir ?? prior.questions_dir,
        ...(prior.skill_run_id ? { skill_run_id: prior.skill_run_id } : {}),
      }, deps);
    }
    // A start is a new skill run: a fresh HIVE_RUN_ID, so a real re-kickoff is never mistaken for
    // a continuation of an earlier one.
    const skillRunId = randomUUID();
    await deps.invoker.invokeSkill(target.cwd, target.skill_prompt, skillRunId);
    return parkPendingEnvelope({ ...target, skill_run_id: skillRunId }, deps);
  });
  return result ?? { outcome: "claimed", ticket_id: target.ticket_id };
}

/**
 * Applies the ticket's submitted answers to the parked envelope and re-invokes the skill exactly
 * once, then parks on the next envelope or completes. One feed read; never polls.
 */
export async function resumeBridgedSkill(target: BridgeTarget, deps: BridgeDeps): Promise<ResumeOutcome> {
  const result = await withLock(target.cwd, target.ticket_id, async (): Promise<ResumeOutcome> => {
    const binding = readBinding(target.cwd, target.ticket_id);
    if (!binding) {
      throw new MinervaError("NOT_FOUND", `no hive feed bridge binding for ticket ${target.ticket_id} under ${target.cwd}`);
    }
    const base = { ticket_id: binding.ticket_id, park_epoch: binding.park_epoch };
    if (!binding.envelope) return { outcome: "complete", ...base };
    if (binding.resumed?.park_epoch === binding.park_epoch) return { outcome: "already_resumed", ...base };

    const state = await deps.feed.questionState(binding.ticket_id, HIVE_BRIDGE_RUNNER);
    if (!state) {
      return { outcome: "stale_handle", ...base, reason: `core-api lists no ${HIVE_BRIDGE_RUNNER} question ticket ${binding.ticket_id}` };
    }
    if (state.run_id !== null && state.run_id !== binding.envelope.id) {
      return { outcome: "stale_handle", ...base, reason: `ticket now carries questions for ${state.run_id}, not envelope ${binding.envelope.id}` };
    }
    const posted = Object.keys(binding.qids);
    if (!state.submitted) {
      return { outcome: "waiting", ...base, open_qids: posted.filter((qid) => !(qid in state.answers)) };
    }
    if (!existsSync(binding.envelope.path)) {
      return { outcome: "stale_handle", ...base, reason: `envelope ${binding.envelope.path} is gone (consumed or removed)` };
    }
    const envelope = listEnvelopes(target.cwd, binding.questions_dir).find((e) => e.id === binding.envelope!.id);
    if (!envelope || envelope.status !== "pending") {
      return { outcome: "stale_handle", ...base, reason: `envelope ${binding.envelope.id} is no longer pending` };
    }

    const problems: string[] = [];
    const answers: { qid: string; answer: string | string[] }[] = [];
    for (const feed of posted) {
      const qid = binding.qids[feed]!;
      const text = state.answers[feed];
      if (text === undefined) {
        problems.push(`qid ${feed} has no submitted answer`);
        continue;
      }
      const question = envelope.questions.find((q) => q.qid === qid);
      if (!question) problems.push(`envelope ${envelope.id} has no question ${qid}`);
      else answers.push({ qid, answer: toEnvelopeAnswer(question, text) });
    }
    if (problems.length) return { outcome: "refused", ...base, problems };

    const closed = writeAnswersOntoEnvelope(envelope.path, answers);
    if (!closed) {
      return { outcome: "refused", ...base, problems: [`envelope ${envelope.id} still has an unanswered required question`] };
    }
    // The claim, before the skill runs: a second resume of this park now invokes nothing.
    writeBinding(target.cwd, {
      ...binding,
      resumed: { park_epoch: binding.park_epoch, submitted_at: state.submitted_at, at: (deps.now ?? (() => new Date()))().toISOString() },
    });
    await deps.invoker.invokeSkill(target.cwd, binding.skill_prompt, binding.skill_run_id);
    return parkPendingEnvelope({
      cwd: target.cwd,
      ticket_id: binding.ticket_id,
      questions_dir: binding.questions_dir,
      skill_prompt: binding.skill_prompt,
      ...(binding.skill_run_id ? { skill_run_id: binding.skill_run_id } : {}),
    }, deps);
  });
  return result ?? { outcome: "claimed", ticket_id: target.ticket_id };
}

/** Read-only: the ticket's binding, as stored. */
export function bridgeStatus(target: BridgeTarget): { binding: BridgeBinding | null } {
  return { binding: readBinding(target.cwd, target.ticket_id) };
}

// --- ABI handlers (dispatch.ts) --------------------------------------------------------------

function stringParam(params: Record<string, unknown>, key: string, required: boolean): string | undefined {
  const value = params[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new MinervaError("VALIDATION_FAILED", `${key} must be a non-empty string`);
  }
  return value;
}

function targetFrom(params: Record<string, unknown>): BridgeTarget {
  const cwd = stringParam(params, "cwd", true)!;
  if (!isAbsolute(cwd) || !existsSync(cwd)) throw new MinervaError("VALIDATION_FAILED", `cwd must be an existing absolute path, got ${cwd}`);
  const ticket_id = safeTicket(stringParam(params, "ticket_id", true)!);
  const questions_dir = stringParam(params, "questions_dir", false);
  if (questions_dir !== undefined && (isAbsolute(questions_dir) || questions_dir.split(/[\\/]/).includes(".."))) {
    throw new MinervaError("VALIDATION_FAILED", "questions_dir must be relative to cwd");
  }
  return { cwd, ticket_id, ...(questions_dir ? { questions_dir } : {}) };
}

/** Until plugin-hive#341 ships, a skill without the plugin dir writes no envelope (PANT-1259). */
const PLUGIN_DIR_WARNING =
  "MINERVA_HIVE_PLUGIN_DIR is unset: a plugin-hive skill writes no question envelope without it, so a run that should have parked reports complete";

function withWarning<T extends { outcome: string }>(result: T): Record<string, unknown> {
  return result.outcome === "complete" && !process.env.MINERVA_HIVE_PLUGIN_DIR ? { ...result, warning: PLUGIN_DIR_WARNING } : { ...result };
}

export function defaultBridgeDeps(): BridgeDeps {
  return { feed: httpFeedClient(), invoker: new ForkedHiveDriver() };
}

/** ABI `startHiveBridge`: run a skill and park its question envelope on the ticket. */
export async function startHiveBridge(params: Record<string, unknown>, deps: BridgeDeps = defaultBridgeDeps()): Promise<Record<string, unknown>> {
  const target = targetFrom(params);
  const skill_prompt = stringParam(params, "skill_prompt", true)!;
  return withWarning(await startBridgedSkill({ ...target, skill_prompt }, deps));
}

/** ABI `resumeHiveBridge`: apply the ticket's submitted answers and re-invoke the skill once. */
export async function resumeHiveBridge(params: Record<string, unknown>, deps: BridgeDeps = defaultBridgeDeps()): Promise<Record<string, unknown>> {
  return withWarning(await resumeBridgedSkill(targetFrom(params), deps));
}
