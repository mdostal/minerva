// Escalation Classification (AD-2) — self-classification of each extracted question against
// the anchored escalate/absorb principle (docs/initial-info.md / docs/architecture.md AD-2):
// escalate strategic/ambiguous/irreversible/low-confidence questions; absorb routine/
// mechanical/pre-decided ones. When genuinely uncertain, always escalate -- never guess.
//
// Composed into the SAME claude -p / --json-schema call kickoff-engine already makes for
// extraction (question-extraction.ts) -- AD-2 requires the classification be judged "at
// question-generation time by the same planning persona that generates the question," so this
// is one combined schema, not a second model call. See
// .pHive/epics/agent-drivable-core/docs/classification-pairs.md for the checkpoint evidence.

import { QUESTION_SCHEMA_PROPERTY } from "./question-extraction.ts";
import type { Channel } from "./run-manager.ts";

// PANT-2968: the schema forces a `question` string on every turn, so a turn that asked nothing
// (an idle notice, a status report, "awaiting your next request") used to come back as a
// "question" and park the run on it. turn_outcome is the explicit verdict that lets the model say
// so instead: no_question means nothing in this turn needs an answer before work can continue.
const TURN_OUTCOME_SCHEMA_PROPERTY = {
  type: "string",
  enum: ["question", "no_question"],
  description:
    "Whether this turn actually asks something. Choose question only if you need an answer " +
    "from someone before you can continue the work. Choose no_question if you are not asking " +
    "anything: you are idle, have no task in progress, are reporting status or finished work, " +
    "or are only saying you are ready for or awaiting the next request. An offer of optional " +
    "follow-up work that nothing depends on is no_question too. When you choose no_question, " +
    "put your closing statement verbatim in the question field. When genuinely uncertain, " +
    "choose question -- never guess.",
};

const CLASSIFICATION_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    turn_outcome: TURN_OUTCOME_SCHEMA_PROPERTY,
    question: QUESTION_SCHEMA_PROPERTY,
    suggested_channel: {
      type: "string",
      enum: ["agent", "human"],
      description:
        "Classify the question you are about to ask. Escalate to human if the question is " +
        "strategic, ambiguous, irreversible, or you have low confidence in a safe default " +
        "answer. Classify as agent if the question is routine, mechanical, or has an " +
        "obvious/safe pre-decided default that a coding agent could answer on the human " +
        "operator's behalf without real risk. When genuinely uncertain, always choose human " +
        "-- never guess.",
    },
    confidence: {
      type: "number",
      description: "Your confidence, 0.0 to 1.0, in the suggested_channel classification above.",
    },
    reason: {
      type: "string",
      description: "One concise sentence explaining why you classified it this way.",
    },
  },
  required: ["turn_outcome", "question", "suggested_channel", "confidence", "reason"],
});

export function classificationSchemaArgs(): string[] {
  return ["--json-schema", CLASSIFICATION_SCHEMA];
}

// How the question text was obtained (PANT-2968). "parsed": the model's structured result
// carried a `question` field. "passthrough": it did not (unparseable result, or no usable
// `question`), so `text` is the turn's raw output, kept so nothing is lost -- it may not be a
// question at all.
export type QuestionExtraction = "parsed" | "passthrough";

// The model's verdict on whether the turn asked anything. Only a parsed result can say
// no_question; everything else -- a passthrough, a missing or unknown verdict -- reads as
// "question", the escalate-when-uncertain default.
export type TurnOutcome = "question" | "no_question";

export interface ClassifiedQuestion {
  text: string;
  suggested_channel: Channel;
  confidence: number;
  reason: string;
  extraction: QuestionExtraction;
  outcome: TurnOutcome;
}

export const SAFE_DEFAULT_REASON =
  "classification unavailable (unparseable or missing fields) -- defaulted to human per " +
  "the 'when uncertain, escalate' principle";

// Parses the structured JSON result into question + classification. Any failure to parse, or
// any missing/invalid classification field, falls back to the safe default (channel: human,
// confidence: 0) rather than guessing a channel or throwing -- consistent with AD-2/AD-5's
// hard exclusion against auto-resolution. The question text itself still falls back to raw-prose
// passthrough (matching question-extraction.ts's own fallback), since a run should never lose
// the question just because classification failed alongside it.
export function extractClassifiedQuestion(rawResult: string): ClassifiedQuestion {
  let parsed: any;
  try {
    parsed = JSON.parse(rawResult);
  } catch {
    return {
      text: rawResult.trim(),
      suggested_channel: "human",
      confidence: 0,
      reason: SAFE_DEFAULT_REASON,
      extraction: "passthrough",
      outcome: "question",
    };
  }

  const hasQuestion = Boolean(parsed) && typeof parsed.question === "string" && parsed.question.trim().length > 0;
  const text = hasQuestion ? parsed.question.trim() : rawResult.trim();
  const extraction: QuestionExtraction = hasQuestion ? "parsed" : "passthrough";
  const outcome: TurnOutcome = hasQuestion && parsed.turn_outcome === "no_question" ? "no_question" : "question";

  const channel: Channel =
    parsed && (parsed.suggested_channel === "agent" || parsed.suggested_channel === "human")
      ? parsed.suggested_channel
      : "human";

  const confidence: number =
    parsed && typeof parsed.confidence === "number" && parsed.confidence >= 0 && parsed.confidence <= 1
      ? parsed.confidence
      : 0;

  const reason: string =
    parsed && typeof parsed.reason === "string" && parsed.reason.trim().length > 0
      ? parsed.reason.trim()
      : SAFE_DEFAULT_REASON;

  return { text, suggested_channel: channel, confidence, reason, extraction, outcome };
}

// True for the zero-confidence fallback above. Run records written before `extraction` existed
// carry no marker, so this is how a reader (minerva report) recognises a passthrough on them.
export function isSafeDefaultClassification(q: { confidence: number; reason: string }): boolean {
  return q.confidence === 0 && q.reason === SAFE_DEFAULT_REASON;
}

// --- Classification-only path (forked-driver-integration epic) -----------------------------
// ForkedHiveDriver's envelope questions arrive already-structured (text/kind/options straight
// from the envelope) -- no extraction step is needed, unlike SpawnDriver's
// prose-scraping turns. This is a SEPARATE, smaller schema that requests only the
// classification fields, reusing the exact same safe-default fallback discipline as
// extractClassifiedQuestion() above. Each call classifies exactly one question -- callers
// classify a multi-question envelope's batch by calling this once per question, never bundling
// several questions' judgments into one ambiguous response.

const CLASSIFICATION_ONLY_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    suggested_channel: {
      type: "string",
      enum: ["agent", "human"],
      description:
        "Classify the given question. Escalate to human if the question is strategic, " +
        "ambiguous, irreversible, or you have low confidence in a safe default answer. " +
        "Classify as agent if the question is routine, mechanical, or has an obvious/safe " +
        "pre-decided default that a coding agent could answer on the human operator's behalf " +
        "without real risk. When genuinely uncertain, always choose human -- never guess.",
    },
    confidence: {
      type: "number",
      description: "Your confidence, 0.0 to 1.0, in the suggested_channel classification above.",
    },
    reason: {
      type: "string",
      description: "One concise sentence explaining why you classified it this way.",
    },
  },
  required: ["suggested_channel", "confidence", "reason"],
});

export function classificationOnlySchemaArgs(): string[] {
  return ["--json-schema", CLASSIFICATION_ONLY_SCHEMA];
}

export type Classification = Omit<ClassifiedQuestion, "text" | "extraction" | "outcome">;

// Same safe-default fallback discipline as extractClassifiedQuestion(): any parse failure or
// missing/invalid field falls back to human/confidence-0/a safe-default reason, never guesses,
// never throws.
export function extractClassification(rawResult: string): Classification {
  let parsed: any;
  try {
    parsed = JSON.parse(rawResult);
  } catch {
    return {
      suggested_channel: "human",
      confidence: 0,
      reason: SAFE_DEFAULT_REASON,
    };
  }

  const channel: Channel =
    parsed && (parsed.suggested_channel === "agent" || parsed.suggested_channel === "human")
      ? parsed.suggested_channel
      : "human";

  const confidence: number =
    parsed && typeof parsed.confidence === "number" && parsed.confidence >= 0 && parsed.confidence <= 1
      ? parsed.confidence
      : 0;

  const reason: string =
    parsed && typeof parsed.reason === "string" && parsed.reason.trim().length > 0
      ? parsed.reason.trim()
      : SAFE_DEFAULT_REASON;

  return { suggested_channel: channel, confidence, reason };
}
