// Minerva's implementation of the L1 interaction-lifecycle contract (pantheon-v2
// contracts/l1/interaction-lifecycle.ts, story p2-03 / PANT-1250).
//
// MinervaLifecycle is the port-level adapter the shared conformance suite
// (contracts/l1/interaction-lifecycle.contract.ts) runs against. It holds nothing durable itself:
// the park record, the resumed markers and the claim all live on the host ports it is given, so a
// second instance on the same host is a restarted process. The rules it applies are Minerva's own
// -- the cause fit (causeFitProblems, shared with kickoff-engine's resumeOnCause), whole-set answer
// checks (an answer set is accepted whole or refused whole, PANT-697 option (a)), the claim order
// of resumeOnCause (stale -> already resumed -> claim -> fit -> drive) and the mandatory degraded
// path (a session that is gone or rejects rebuilds from state_ref).
//
// The types below are structural copies of the contract's, so this module has no runtime
// dependency on pantheon-v2 (a private repo, pulled in only as an optional devDependency for the
// suite). Binding these ports to the kickoff-engine run record under MINERVA_HOME and to Minerva's
// Driver is the Pantheon adapter (PANT-705).

export const MINERVA_INTEGRATION_ID = "minerva";
export const PARK_RECORD_SCHEMA_ID = "pantheon:park-record/v1";

// What Minerva declares in the runner registry's `interaction` block: every stored park kind,
// both resume methods, pushed signals, and a file park store under MINERVA_HOME.
export const MINERVA_INTERACTION_CAPABILITIES = {
  park_kinds: ["awaiting-answer", "awaiting-time", "awaiting-signal"],
  resume_methods: ["session", "state"],
  signal_push: true,
  park_store: "file",
} as const satisfies {
  park_kinds: readonly LifecycleParkKind[];
  resume_methods: readonly ("session" | "state")[];
  signal_push: boolean;
  park_store: "file" | "ticket-metadata";
};

export type LifecycleParkKind = "awaiting-answer" | "awaiting-time" | "awaiting-signal";

export type LifecycleParkReason =
  | { kind: "awaiting-answer"; question_id: string; open_qids: string[] }
  | { kind: "awaiting-time"; not_before: string; not_after?: string; renewals: number }
  | { kind: "awaiting-signal"; signal_key: string; not_after?: string };

export interface LifecycleStateRef {
  kind: "git" | "file" | "artifact";
  repo?: string;
  branch?: string;
  sha?: string;
  path?: string;
}

export interface LifecycleParkRecord {
  schema: typeof PARK_RECORD_SCHEMA_ID;
  integration: string;
  run_id: string;
  park_epoch: number;
  reason: LifecycleParkReason;
  parked_at: string;
  open_qids: string[];
  state_ref: LifecycleStateRef;
  resume: { method: "session" | "state"; session_id?: string };
  workspace: { host?: string; path?: string; hold_expires_at?: string };
}

export interface LifecycleAnswer {
  qid: string;
  answer: unknown;
}

export interface ResumeEvidence {
  observed_at: string;
  signal_key?: string;
  detail?: Record<string, unknown>;
}

export type LifecycleResumeInput =
  | { answers: LifecycleAnswer[]; actor: string }
  | { cause: "time" | "signal"; evidence: ResumeEvidence };

export type LifecycleResumeResult =
  | { outcome: "resumed"; run_id: string; park_epoch: number; resumed_via: "session" | "state" }
  | { outcome: "already_resumed"; run_id: string; park_epoch: number }
  | { outcome: "stale_handle"; run_id: string; park_epoch: number; recorded_at: string }
  | { outcome: "refused"; run_id: string; park_epoch: number; problems: string[] }
  | { outcome: "claimed"; run_id: string; park_epoch: number; claimed_by: string };

export interface LifecycleHostPorts {
  store: {
    read(integration: string, runId: string): Promise<LifecycleParkRecord | null>;
    write(record: LifecycleParkRecord): Promise<void>;
  };
  state: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
  };
  claims: {
    acquire(key: string, claimant: string): Promise<{ ok: true } | { ok: false; claimed_by: string }>;
    release(key: string, claimant: string): Promise<void>;
  };
  driver: {
    attachSession(sessionId: string | undefined): Promise<boolean>;
    rebuildFromState(ref: LifecycleStateRef): Promise<void>;
    continueRun(run: { run_id: string; park_epoch: number; via: "session" | "state"; input: LifecycleResumeInput }): Promise<void>;
    recordStaleAnswers(entry: { run_id: string; park_epoch: number; actor: string; answers: LifecycleAnswer[] }): Promise<void>;
  };
}

// --- Minerva's fit rules ----------------------------------------------------------------------

// Why a non-answer cause does not resume a park of `reason`; empty when it does. Shared with
// kickoff-engine's resumeOnCause so the engine and the lifecycle adapter apply one rule.
export function causeFitProblems(
  reason: { kind: "awaiting-answer"; question_id: string } | { kind: "awaiting-time"; not_before: string } | { kind: "awaiting-signal"; signal_key: string },
  cause: "time" | "signal",
  evidence: ResumeEvidence,
): string[] {
  if (reason.kind === "awaiting-answer") {
    return [`run is parked awaiting an answer to ${reason.question_id}; answer it with submitAnswers`];
  }
  if (reason.kind === "awaiting-time") {
    if (cause !== "time") return [`run is parked awaiting time, not a ${cause}`];
    if (Date.parse(evidence.observed_at) < Date.parse(reason.not_before)) {
      return [`observed_at ${evidence.observed_at} is before the park's not_before ${reason.not_before}`];
    }
    return [];
  }
  if (cause !== "signal") return [`run is parked awaiting signal ${reason.signal_key}, not ${cause}`];
  if (evidence.signal_key !== undefined && evidence.signal_key !== reason.signal_key) {
    return [`signal ${evidence.signal_key} is not the park's signal ${reason.signal_key}`];
  }
  return [];
}

// Every reason an answer set cannot be applied whole; empty when it can.
export function answerSetProblems(reason: LifecycleParkReason, openQids: readonly string[], answers: readonly LifecycleAnswer[]): string[] {
  if (reason.kind !== "awaiting-answer") return [`run is parked ${reason.kind}, which no answer resumes`];
  const problems: string[] = [];
  const open = new Set(openQids);
  const seen = new Set<string>();
  for (const { qid } of answers) {
    if (seen.has(qid)) problems.push(`qid ${qid} is answered twice`);
    else if (!open.has(qid)) problems.push(`qid ${qid} is not open on this park`);
    seen.add(qid);
  }
  return problems;
}

const STORED_KINDS: ReadonlySet<string> = new Set(["awaiting-answer", "awaiting-time", "awaiting-signal"]);

function isIso(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// Every reason `record` is not a park record Minerva may store; empty when it is.
export function parkRecordProblems(record: LifecycleParkRecord, integration: string): string[] {
  const problems: string[] = [];
  const r = record as unknown as Record<string, unknown> | null;
  if (!r || typeof r !== "object") return ["park record must be an object"];
  if (r.schema !== PARK_RECORD_SCHEMA_ID) problems.push(`schema must be ${PARK_RECORD_SCHEMA_ID}`);
  if (r.integration !== integration) problems.push(`record belongs to ${String(r.integration)}, not ${integration}`);
  if (!nonEmpty(r.run_id)) problems.push("run_id must be a non-empty string");
  if (typeof r.park_epoch !== "number" || !Number.isInteger(r.park_epoch) || r.park_epoch < 0) {
    problems.push("park_epoch must be a non-negative integer");
  }
  if (!isIso(r.parked_at)) problems.push("parked_at must be an ISO timestamp");
  const openQids = r.open_qids;
  if (!Array.isArray(openQids) || !openQids.every(nonEmpty)) problems.push("open_qids must be an array of qids");

  const reason = r.reason as Record<string, unknown> | undefined;
  if (!reason || typeof reason !== "object" || !STORED_KINDS.has(String(reason.kind))) {
    // provider-limit is derived from a failure and lifts on its own; it is never stored.
    problems.push(`reason.kind ${String(reason?.kind)} cannot be stored (awaiting-answer, awaiting-time or awaiting-signal)`);
  } else if (reason.kind === "awaiting-answer") {
    const reasonQids = reason.open_qids;
    if (!nonEmpty(reason.question_id)) problems.push("reason.question_id must be a non-empty string");
    if (!Array.isArray(reasonQids) || reasonQids.length === 0 || !reasonQids.every(nonEmpty)) {
      problems.push("reason.open_qids must name at least one qid");
    } else if (Array.isArray(openQids) && !sameQids(reasonQids as string[], openQids as string[])) {
      problems.push("open_qids must equal reason.open_qids for an awaiting-answer park");
    }
  } else if (reason.kind === "awaiting-time") {
    if (!isIso(reason.not_before)) problems.push("reason.not_before must be an ISO timestamp");
    if (!isIso(reason.not_after)) problems.push("reason.not_after must be an ISO timestamp");
    if (typeof reason.renewals !== "number" || !Number.isInteger(reason.renewals) || reason.renewals < 0) {
      problems.push("reason.renewals must be a non-negative integer");
    }
  } else {
    if (!nonEmpty(reason.signal_key)) problems.push("reason.signal_key must be a non-empty string");
    if (reason.not_after !== undefined && !isIso(reason.not_after)) problems.push("reason.not_after must be an ISO timestamp");
  }

  const stateRef = r.state_ref as Record<string, unknown> | undefined;
  if (!stateRef || typeof stateRef !== "object" || !["git", "file", "artifact"].includes(String(stateRef.kind))) {
    problems.push("state_ref.kind must be git, file or artifact");
  }
  const resume = r.resume as Record<string, unknown> | undefined;
  if (!resume || (resume.method !== "session" && resume.method !== "state")) {
    problems.push("resume.method must be session or state");
  } else if (resume.method === "session" && !nonEmpty(resume.session_id)) {
    problems.push('resume.method "session" needs a session_id');
  }
  if (!r.workspace || typeof r.workspace !== "object") problems.push("workspace must be an object");
  return problems;
}

function sameQids(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((qid) => set.has(qid));
}

function inputProblems(input: LifecycleResumeInput): string[] {
  const i = input as unknown as Record<string, unknown> | null;
  if (!i || typeof i !== "object") return ["resume input must be an object"];
  const hasAnswers = "answers" in i;
  const hasCause = "cause" in i;
  if (hasAnswers === hasCause) return ["resume input must carry either an answer set or a cause, not both or neither"];
  if (hasAnswers) {
    const problems: string[] = [];
    if (!Array.isArray(i.answers) || i.answers.length === 0) problems.push("answers must be a non-empty array");
    else if (!i.answers.every((a) => a && typeof a === "object" && nonEmpty((a as LifecycleAnswer).qid) && (a as LifecycleAnswer).answer !== undefined)) {
      problems.push("every answer needs a qid and an answer");
    }
    if (!nonEmpty(i.actor)) problems.push("actor must be a non-empty string");
    return problems;
  }
  const evidence = i.evidence as Record<string, unknown> | undefined;
  if (i.cause !== "time" && i.cause !== "signal") return ['cause must be "time" or "signal"'];
  if (!evidence || !isIso(evidence.observed_at)) return ["evidence.observed_at must be an ISO timestamp"];
  return [];
}

// --- The adapter ------------------------------------------------------------------------------

export class MinervaLifecycle {
  readonly integration = MINERVA_INTEGRATION_ID;

  constructor(
    private readonly host: LifecycleHostPorts,
    private readonly processId: string,
  ) {}

  // Parks the run: validates the record against Minerva's rules and writes it before returning,
  // so the process may exit right after. An invalid record (provider-limit included) is refused
  // and nothing is written.
  async park(record: LifecycleParkRecord): Promise<void> {
    const problems = parkRecordProblems(record, this.integration);
    if (problems.length > 0) throw new Error(`minerva refuses the park record: ${problems.join("; ")}`);
    await this.host.store.write(structuredClone(record));
  }

  async resume(record: Pick<LifecycleParkRecord, "run_id" | "park_epoch">, input: LifecycleResumeInput): Promise<LifecycleResumeResult> {
    const { run_id, park_epoch } = record;
    const malformed = inputProblems(input);
    if (malformed.length > 0) return { outcome: "refused", run_id, park_epoch, problems: malformed };

    // Stale first: the durable record, not the caller's copy, says which park is open.
    const current = await this.host.store.read(this.integration, run_id);
    if (!current || current.park_epoch !== park_epoch) {
      if ("answers" in input) {
        await this.host.driver.recordStaleAnswers({ run_id, park_epoch, actor: input.actor, answers: structuredClone(input.answers) });
      }
      return { outcome: "stale_handle", run_id, park_epoch, recorded_at: new Date().toISOString() };
    }

    const key = `${this.integration}/${run_id}#${park_epoch}`;
    if (await this.wasResumed(key)) return { outcome: "already_resumed", run_id, park_epoch };

    const claim = await this.host.claims.acquire(key, this.processId);
    if (!claim.ok) return { outcome: "claimed", run_id, park_epoch, claimed_by: claim.claimed_by };
    try {
      // Another process may have finished between the check above and the claim.
      if (await this.wasResumed(key)) return { outcome: "already_resumed", run_id, park_epoch };

      const problems =
        "answers" in input ? answerSetProblems(current.reason, current.open_qids, input.answers) : causeFitProblems(current.reason, input.cause, input.evidence);
      if (problems.length > 0) return { outcome: "refused", run_id, park_epoch, problems };

      const via = await this.reattach(current);
      await this.host.driver.continueRun({ run_id, park_epoch, via, input: structuredClone(input) });
      // Marked only after the turn ran: a process that dies mid-turn leaves the park resumable.
      await this.host.state.set(`resumed:${key}`, new Date().toISOString());
      return { outcome: "resumed", run_id, park_epoch, resumed_via: via };
    } finally {
      await this.host.claims.release(key, this.processId);
    }
  }

  private async wasResumed(key: string): Promise<boolean> {
    return (await this.host.state.get(`resumed:${key}`)) !== null;
  }

  // The session is an optimisation; state_ref is authoritative. A session that is missing, gone
  // or rejected falls back to a rebuild from state_ref (the mandatory degraded path).
  private async reattach(record: LifecycleParkRecord): Promise<"session" | "state"> {
    if (record.resume.method === "session" && record.resume.session_id) {
      try {
        if (await this.host.driver.attachSession(record.resume.session_id)) return "session";
      } catch {
        // The provider forgot the session; rebuild below.
      }
    }
    await this.host.driver.rebuildFromState(record.state_ref);
    return "state";
  }
}
