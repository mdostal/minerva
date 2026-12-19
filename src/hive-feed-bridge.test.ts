// hive-feed-bridge.test.ts -- PANT-1255. Hermetic: a fake feed (core-api's question ticket state)
// and a fake skill that does what a headless plugin-hive skill does on disk (write a pending
// envelope and stop; on re-invoke consume the answered envelope and either finish or park again).

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  HIVE_BRIDGE_RUNNER,
  bindingPath,
  feedQid,
  httpFeedClient,
  parkPendingEnvelope,
  readBinding,
  resumeBridgedSkill,
  resumeHiveBridge,
  startHiveBridge,
  startBridgedSkill,
  toEnvelopeAnswer,
  type FeedClient,
  type FeedQuestionState,
  type RaiseQuestionsBody,
  type SkillInvoker,
} from "./hive-feed-bridge.ts";

const TICKET = "PANT-9001";
const PROMPT = "/hive:kickoff plan the widget";
let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "hive-feed-bridge-"));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function writeEnvelope(id: string, questions: Record<string, unknown>[], status = "pending"): string {
  const dir = join(cwd, ".pHive", "questions");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.yaml`);
  writeFileSync(
    path,
    stringifyYaml({
      id,
      skill: "kickoff",
      phase: "scope",
      status,
      provenance: { raised_by: "kickoff", raised_at: "2026-12-08T00:00:00Z" },
      deadline: "2026-12-09T00:00:00Z",
      renewal_count: 0,
      questions,
    }),
  );
  return path;
}

const Q1 = { qid: "q1", text: "Which database?", kind: "single-select", options: ["postgres", "sqlite"], required: true, answer: null };
const Q2 = { qid: "q2", text: "Which regions?", kind: "multi-select", options: ["eu", "us", "ap"], required: true, answer: null };

/** The core-api side: raised question sets per ticket, answered and submitted by "a surface". */
class FakeFeed implements FeedClient {
  raised: RaiseQuestionsBody[] = [];
  reads = 0;
  state = new Map<string, FeedQuestionState>();
  async raiseQuestions(body: RaiseQuestionsBody) {
    this.raised.push(body);
    this.state.set(body.ticket_id, {
      ticket_id: body.ticket_id,
      run_id: body.run_ref.run_id,
      qids: body.questions.map((q) => q.qid),
      answers: {},
      submitted: false,
      submitted_at: null,
    });
    return { ticket_id: body.ticket_id, qids: body.questions.map((q) => q.qid) };
  }
  async questionState(ticketId: string, runner: string) {
    this.reads++;
    assert.equal(runner, HIVE_BRIDGE_RUNNER);
    return this.state.get(ticketId) ?? null;
  }
  /** What any answer surface does through core-api's partial + submit routes. */
  answer(ticketId: string, answers: Record<string, string>, submit = true) {
    const s = this.state.get(ticketId)!;
    Object.assign(s.answers, answers);
    if (submit) {
      s.submitted = true;
      s.submitted_at = "2026-12-08T01:00:00Z";
    }
  }
}

/** A headless skill: each invocation runs the next scripted step against the workspace. */
class FakeSkill implements SkillInvoker {
  calls: { cwd: string; prompt: string; runId?: string; envelopes: unknown[] }[] = [];
  constructor(private steps: (() => void)[]) {}
  async invokeSkill(dir: string, prompt: string, runId?: string) {
    const qdir = join(dir, ".pHive", "questions");
    const envelopes = existsSync(qdir)
      ? readdirSync(qdir).map((f) => parseYaml(readFileSync(join(qdir, f), "utf8")))
      : [];
    this.calls.push({ cwd: dir, prompt, runId, envelopes });
    const step = this.steps.shift();
    if (!step) throw new Error("skill invoked more times than scripted");
    step();
    return {};
  }
}

/** The plugin-hive gateway consuming an answered envelope: it deletes the file. */
function consume(path: string) {
  const env = parseYaml(readFileSync(path, "utf8"));
  assert.equal(env.status, "answered", "the skill must only ever see an answered envelope on resume");
  rmSync(path);
}

test("start parks the skill's pending envelope on the ticket through the feed API", async () => {
  const feed = new FakeFeed();
  const skill = new FakeSkill([() => writeEnvelope("kickoff-e1", [Q1, Q2])]);
  const out = await startBridgedSkill({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, { feed, invoker: skill });

  assert.equal(out.outcome, "parked");
  assert.equal(skill.calls.length, 1);
  assert.equal(feed.raised.length, 1);
  const body = feed.raised[0]!;
  assert.equal(body.ticket_id, TICKET);
  assert.deepEqual(body.run_ref, { runner: HIVE_BRIDGE_RUNNER, run_id: "kickoff-e1" });
  assert.deepEqual(body.questions.map((q) => q.qid), ["kickoff-e1/q1", "kickoff-e1/q2"]);
  assert.deepEqual(body.questions[0]!.options, ["postgres", "sqlite"]);
  assert.equal(body.questions[1]!.kind, "multi-select");
  assert.match(body.questions[0]!.context!, /kickoff/);

  const binding = readBinding(cwd, TICKET)!;
  assert.equal(binding.park_epoch, 1);
  assert.equal(binding.skill_prompt, PROMPT);
  assert.equal(binding.envelope?.id, "kickoff-e1");
  assert.deepEqual(binding.qids, { "kickoff-e1/q1": "q1", "kickoff-e1/q2": "q2" });
});

test("an answer writes onto the envelope and re-invokes the original prompt exactly once", async () => {
  const feed = new FakeFeed();
  let envPath = "";
  const skill = new FakeSkill([
    () => {
      envPath = writeEnvelope("kickoff-e1", [Q1, Q2]);
    },
    () => consume(envPath),
  ]);
  const deps = { feed, invoker: skill };
  await startBridgedSkill({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps);

  feed.answer(TICKET, { "kickoff-e1/q1": "postgres", "kickoff-e1/q2": '["eu","us"]' });
  const first = await resumeBridgedSkill({ cwd, ticket_id: TICKET }, deps);
  assert.equal(first.outcome, "complete");
  assert.equal(skill.calls.length, 2);
  assert.equal(skill.calls[1]!.prompt, PROMPT, "re-invoked with the ORIGINAL prompt, not a session resume");
  // PANT-2120: the start mints one skill run id and the resume re-uses it as HIVE_RUN_ID.
  assert.match(skill.calls[0]!.runId ?? "", /^[0-9a-f-]{36}$/);
  assert.equal(skill.calls[1]!.runId, skill.calls[0]!.runId, "the resume continues the same skill run");
  const seen = skill.calls[1]!.envelopes[0] as { status: string; questions: { answer: unknown }[] };
  assert.equal(seen.status, "answered");
  assert.deepEqual(seen.questions.map((q) => q.answer), ["postgres", ["eu", "us"]]);

  // The same answer delivered again (a second surface, a duplicate board re-run): nothing runs.
  const second = await resumeBridgedSkill({ cwd, ticket_id: TICKET }, deps);
  assert.equal(second.outcome, "complete");
  assert.equal(skill.calls.length, 2, "exactly one re-invocation");
});

test("a repeat resume of a claimed park returns already_resumed and invokes nothing", async () => {
  const feed = new FakeFeed();
  let envPath = "";
  // The resumed skill crashes mid-turn without consuming or re-parking.
  const skill = new FakeSkill([
    () => {
      envPath = writeEnvelope("kickoff-e1", [Q1]);
    },
    () => {
      throw new Error("provider died mid-turn");
    },
  ]);
  const deps = { feed, invoker: skill };
  await startBridgedSkill({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps);
  feed.answer(TICKET, { "kickoff-e1/q1": "sqlite" });
  await assert.rejects(resumeBridgedSkill({ cwd, ticket_id: TICKET }, deps), /provider died/);
  assert.ok(existsSync(envPath));

  const again = await resumeBridgedSkill({ cwd, ticket_id: TICKET }, deps);
  assert.equal(again.outcome, "already_resumed");
  assert.equal(skill.calls.length, 2);
  assert.equal(readBinding(cwd, TICKET)!.resumed?.park_epoch, 1);
});

test("resume before the answers are submitted waits without invoking (one read, no poll)", async () => {
  const feed = new FakeFeed();
  const skill = new FakeSkill([() => writeEnvelope("kickoff-e1", [Q1, Q2])]);
  const deps = { feed, invoker: skill };
  await startBridgedSkill({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps);
  feed.answer(TICKET, { "kickoff-e1/q1": "postgres" }, false);

  const out = await resumeBridgedSkill({ cwd, ticket_id: TICKET }, deps);
  assert.deepEqual(out, { outcome: "waiting", ticket_id: TICKET, park_epoch: 1, open_qids: ["kickoff-e1/q2"] });
  assert.equal(feed.reads, 1);
  assert.equal(skill.calls.length, 1);
});

test("a skill that parks again is raised on the same ticket as the next epoch", async () => {
  const feed = new FakeFeed();
  let e1 = "";
  const skill = new FakeSkill([
    () => {
      e1 = writeEnvelope("kickoff-e1", [Q1]);
    },
    () => {
      consume(e1);
      writeEnvelope("kickoff-e2", [{ ...Q2, qid: "q1" }]);
    },
    () => {
      rmSync(join(cwd, ".pHive", "questions", "kickoff-e2.yaml"));
    },
  ]);
  const deps = { feed, invoker: skill };
  await startBridgedSkill({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps);
  feed.answer(TICKET, { "kickoff-e1/q1": "postgres" });

  const next = await resumeBridgedSkill({ cwd, ticket_id: TICKET }, deps);
  assert.equal(next.outcome, "parked");
  assert.equal(next.outcome === "parked" && next.park_epoch, 2);
  assert.equal(feed.raised.length, 2);
  assert.deepEqual(feed.raised[1]!.questions.map((q) => q.qid), ["kickoff-e2/q1"], "the same envelope qid gets a fresh feed qid");
  assert.equal(feed.raised[1]!.run_ref.run_id, "kickoff-e2");

  feed.answer(TICKET, { "kickoff-e2/q1": "eu" });
  assert.equal((await resumeBridgedSkill({ cwd, ticket_id: TICKET }, deps)).outcome, "complete");
  assert.equal(skill.calls.length, 3);
});

test("an earlier park's leftover submit flag cannot resume a fresh park", async () => {
  const feed = new FakeFeed();
  const skill = new FakeSkill([() => writeEnvelope("kickoff-e1", [Q1])]);
  const deps = { feed, invoker: skill };
  await startBridgedSkill({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps);
  // The ticket's state still names a previous envelope's run.
  feed.state.set(TICKET, { ...feed.state.get(TICKET)!, run_id: "kickoff-e0", submitted: true, answers: { "kickoff-e1/q1": "x" } });
  const out = await resumeBridgedSkill({ cwd, ticket_id: TICKET }, deps);
  assert.equal(out.outcome, "stale_handle");
  assert.equal(skill.calls.length, 1);
});

test("an envelope already consumed is a stale handle, not a second run", async () => {
  const feed = new FakeFeed();
  let path = "";
  const skill = new FakeSkill([
    () => {
      path = writeEnvelope("kickoff-e1", [Q1]);
    },
  ]);
  const deps = { feed, invoker: skill };
  await startBridgedSkill({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps);
  feed.answer(TICKET, { "kickoff-e1/q1": "postgres" });
  rmSync(path);
  const out = await resumeBridgedSkill({ cwd, ticket_id: TICKET }, deps);
  assert.equal(out.outcome, "stale_handle");
  assert.equal(skill.calls.length, 1);
});

test("a resume while another holds the ticket's lock is claimed and invokes nothing", async () => {
  const feed = new FakeFeed();
  const skill = new FakeSkill([() => writeEnvelope("kickoff-e1", [Q1])]);
  const deps = { feed, invoker: skill };
  await startBridgedSkill({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps);
  feed.answer(TICKET, { "kickoff-e1/q1": "postgres" });
  writeFileSync(`${bindingPath(cwd, TICKET)}.lock`, "12345\n");
  assert.deepEqual(await resumeBridgedSkill({ cwd, ticket_id: TICKET }, deps), { outcome: "claimed", ticket_id: TICKET });
  assert.equal(skill.calls.length, 1);
  assert.equal(feed.reads, 0);
});

test("concurrent resumes of one answer run the skill once", async () => {
  const feed = new FakeFeed();
  let path = "";
  const skill = new FakeSkill([
    () => {
      path = writeEnvelope("kickoff-e1", [Q1]);
    },
    () => consume(path),
  ]);
  const deps = { feed, invoker: skill };
  await startBridgedSkill({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps);
  feed.answer(TICKET, { "kickoff-e1/q1": "postgres" });
  const outs = await Promise.all([1, 2, 3].map(() => resumeBridgedSkill({ cwd, ticket_id: TICKET }, deps)));
  assert.equal(skill.calls.length, 2);
  assert.equal(outs.filter((o) => o.outcome === "complete").length, 1);
});

test("parking an envelope that is already raised does not post it again", async () => {
  const feed = new FakeFeed();
  writeEnvelope("kickoff-e1", [Q1]);
  const deps = { feed, invoker: new FakeSkill([]) };
  const a = await parkPendingEnvelope({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps);
  const b = await parkPendingEnvelope({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps);
  assert.equal(a.outcome, "parked");
  assert.equal(b.outcome, "already_parked");
  assert.equal(feed.raised.length, 1);
  // start on a parked ticket does not run the skill past the open question either.
  assert.equal((await startBridgedSkill({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps)).outcome, "already_parked");
});

test("a skill that finishes without a question completes and raises nothing", async () => {
  const feed = new FakeFeed();
  const out = await startBridgedSkill({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, { feed, invoker: new FakeSkill([() => {}]) });
  assert.equal(out.outcome, "complete");
  assert.equal(feed.raised.length, 0);
});

test("ticket ids are validated before they become a path", async () => {
  assert.throws(() => bindingPath(cwd, "../../etc/passwd"), /ticket_id/);
});

test("multi-select answers map from JSON arrays or single labels", () => {
  const multi = { ...Q2, kind: "multi-select" as const, options: Q2.options, answer: null };
  assert.deepEqual(toEnvelopeAnswer(multi, '["eu","ap"]'), ["eu", "ap"]);
  assert.deepEqual(toEnvelopeAnswer(multi, "eu"), ["eu"]);
  assert.equal(toEnvelopeAnswer({ ...Q1, kind: "single-select" as const, answer: null }, "postgres"), "postgres");
  assert.equal(feedQid("e", "q"), "e/q");
});

// --- HTTP client: the only two routes it ever calls (zero seeds) --------------------------------

function recordingFetch(responses: Record<string, unknown>) {
  const calls: { method: string; url: string; headers: Record<string, string>; body?: string }[] = [];
  const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    calls.push({ url, ...init });
    const key = `${init.method} ${url.replace("http://core.test", "")}`;
    const body = responses[key];
    if (body === undefined) return { ok: false, status: 404, text: async () => "no route" };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { calls, fetchImpl };
}

const headers = async () => ({ "content-type": "application/json", "x-pantheon-operator-token": "t" });

test("http client posts to /api/feed/questions with run_ref and reads submitted_at", async () => {
  const view = {
    ticket_id: "uuid-1",
    identifier: TICKET,
    run_ref: { runner: HIVE_BRIDGE_RUNNER, run_id: "kickoff-e1" },
    questions: [{ qid: "kickoff-e1/q1" }],
    partials: { "kickoff-e1/q1": { answer: "postgres" } },
    submitted_at: "2026-12-08T01:00:00Z",
  };
  const { calls, fetchImpl } = recordingFetch({
    "POST /api/feed/questions": { ticket_id: "uuid-1", qids: ["kickoff-e1/q1"] },
    [`GET /api/feed/questions?surface=${HIVE_BRIDGE_RUNNER}`]: { questions: [view] },
  });
  const client = httpFeedClient({ baseUrl: "http://core.test/", fetchImpl, headers });
  await client.raiseQuestions({
    ticket_id: TICKET,
    raised_by: "x",
    questions: [{ qid: "kickoff-e1/q1", text: "?", kind: "free-text" }],
    run_ref: { runner: HIVE_BRIDGE_RUNNER, run_id: "kickoff-e1" },
  });
  const state = await client.questionState(TICKET, HIVE_BRIDGE_RUNNER);
  assert.deepEqual(state, {
    ticket_id: "uuid-1",
    run_id: "kickoff-e1",
    qids: ["kickoff-e1/q1"],
    answers: { "kickoff-e1/q1": "postgres" },
    submitted: true,
    submitted_at: "2026-12-08T01:00:00Z",
  });
  assert.equal(JSON.parse(calls[0]!.body!).run_ref.runner, HIVE_BRIDGE_RUNNER);
  assert.equal(calls[0]!.headers["x-pantheon-operator-token"], "t");
  for (const c of calls) {
    assert.match(c.url, /^http:\/\/core\.test\/api\/feed\/questions(\?|$)/, `unexpected route ${c.url}`);
    assert.doesNotMatch(c.url, /decision|consus|seed/i);
  }
});

test("http client on a core-api without submitted_at uses the pending list, and only with every qid answered", async () => {
  const view = {
    ticket_id: "uuid-1",
    run_ref: { runner: HIVE_BRIDGE_RUNNER, run_id: "kickoff-e2" },
    questions: [{ qid: "kickoff-e2/q1" }],
    partials: { "kickoff-e1/q1": { answer: "old" } },
  };
  const { fetchImpl } = recordingFetch({
    [`GET /api/feed/questions?surface=${HIVE_BRIDGE_RUNNER}`]: { questions: [view] },
    [`GET /api/feed/questions?surface=${HIVE_BRIDGE_RUNNER}&status=pending`]: { questions: [] },
  });
  const client = httpFeedClient({ baseUrl: "http://core.test", fetchImpl, headers });
  const state = await client.questionState("uuid-1", HIVE_BRIDGE_RUNNER);
  assert.equal(state?.submitted, false, "an earlier park's answers do not count for the new qids");
  assert.equal(await client.questionState("other", HIVE_BRIDGE_RUNNER), null);
});

// --- ABI handlers ---------------------------------------------------------------------------

test("startHiveBridge/resumeHiveBridge validate params and run the bridge", async () => {
  const feed = new FakeFeed();
  let path = "";
  const skill = new FakeSkill([
    () => {
      path = writeEnvelope("kickoff-e1", [Q1]);
    },
    () => consume(path),
  ]);
  const deps = { feed, invoker: skill };
  await assert.rejects(startHiveBridge({ cwd: "relative", ticket_id: TICKET, skill_prompt: PROMPT }, deps), /cwd/);
  await assert.rejects(startHiveBridge({ cwd, ticket_id: TICKET }, deps), /skill_prompt/);
  await assert.rejects(resumeHiveBridge({ cwd, ticket_id: TICKET, questions_dir: "../x" }, deps), /questions_dir/);
  assert.equal(skill.calls.length, 0);

  const parked = await startHiveBridge({ cwd, ticket_id: TICKET, skill_prompt: PROMPT }, deps);
  assert.equal(parked.outcome, "parked");
  feed.answer(TICKET, { "kickoff-e1/q1": "postgres" });
  const saved = process.env.MINERVA_HIVE_PLUGIN_DIR;
  delete process.env.MINERVA_HIVE_PLUGIN_DIR;
  try {
    const done = await resumeHiveBridge({ cwd, ticket_id: TICKET }, deps);
    assert.equal(done.outcome, "complete");
    assert.match(String(done.warning), /MINERVA_HIVE_PLUGIN_DIR/);
  } finally {
    if (saved !== undefined) process.env.MINERVA_HIVE_PLUGIN_DIR = saved;
  }
});

test("resumeHiveBridge without a binding is NOT_FOUND", async () => {
  await assert.rejects(resumeHiveBridge({ cwd, ticket_id: TICKET }, { feed: new FakeFeed(), invoker: new FakeSkill([]) }), (e: Error & { code?: string }) => e.code === "NOT_FOUND");
});
