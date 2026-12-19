// answers-file.ts -- PANT-926: the file contract for staging a batch of answers from any surface.
//
//   {"answers":[{"question_id":"q-1","answer":"SQLite"},{"question_id":"db-host","answer":["fly"]}],
//    "actor":"consus"}
//
// `minerva answer --answers-file <path>` reads this shape and sends it to stageAnswers, which does
// the real per-question validation (open set, channel, kind/options). This module only checks the
// file's own shape, so a malformed file fails with VALIDATION_FAILED before the run is touched.

import { readFileSync } from "node:fs";
import { MinervaError } from "./errors.ts";
import { isValidAnswerValue } from "./staged-input.ts";

export interface AnswersFile {
  answers: { question_id: string; answer: string | string[] }[];
  actor?: string;
}

export function parseAnswersFile(text: string, source = "answers file"): AnswersFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new MinervaError("VALIDATION_FAILED", `${source} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const fail = (why: string): never => {
    throw new MinervaError("VALIDATION_FAILED", `${source} ${why}`);
  };
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail('must be an object {"answers":[...]}');
  const { answers, actor, ...rest } = parsed as Record<string, unknown>;
  const unknown = Object.keys(rest);
  if (unknown.length) fail(`has unknown field(s): ${unknown.join(", ")}`);
  if (!Array.isArray(answers) || answers.length === 0) fail("must have a non-empty answers array");
  (answers as unknown[]).forEach((entry, i) => {
    const e = entry as Record<string, unknown> | null;
    if (!e || typeof e !== "object" || typeof e.question_id !== "string" || !isValidAnswerValue(e.answer)) {
      fail(`answers[${i}] must be {"question_id": string, "answer": string | string[]}`);
    }
  });
  if (actor !== undefined && (typeof actor !== "string" || actor.trim().length === 0)) {
    fail("actor must be a non-empty string when given");
  }
  return { answers: answers as AnswersFile["answers"], ...(actor !== undefined ? { actor: actor as string } : {}) };
}

export function readAnswersFile(path: string): AnswersFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new MinervaError("VALIDATION_FAILED", `Cannot read --answers-file ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return parseAnswersFile(text, `--answers-file ${path}`);
}
