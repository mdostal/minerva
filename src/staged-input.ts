import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { MinervaError } from "./errors.ts";
import { runDir, transcriptPath, type RunRecord } from "./run-manager.ts";

export type AnswerValue = string | string[];

export function isValidAnswerValue(value: unknown): value is AnswerValue {
  return typeof value === "string" || (Array.isArray(value) && value.every((v) => typeof v === "string"));
}

// After a turn advances the run, new input belongs to the current workspace, not its old snapshot.
export function currentPark(record: RunRecord): RunRecord["park"] {
  if (!record.park) return undefined;
  try {
    const parked = readFileSync(join(record.park.bundle_path, "transcript.jsonl"), "utf8");
    const path = transcriptPath(record.run_id);
    const current = existsSync(path) ? readFileSync(path, "utf8") : "";
    return parked === current ? record.park : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export function questionsPath(record: RunRecord): string {
  return join(record.park?.bundle_path ?? runDir(record.run_id), "questions.yaml");
}

export function readStagedAnswers(record: RunRecord, path = questionsPath(record)): Map<string, AnswerValue> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !record.park) return new Map();
    throw error;
  }
  const doc = parse(raw);
  if (doc?.run_id !== record.run_id || !Array.isArray(doc.pending)) {
    throw new MinervaError("VALIDATION_FAILED", "Invalid staged questions.yaml");
  }
  const answers = new Map<string, AnswerValue>();
  for (const entry of doc.pending) {
    if (entry?.answer == null) continue;
    const question = record.questions.find((q) => q.id === entry.id);
    if (question && question.status !== "pending") continue;
    if (!question || entry.channel !== question.channel || !isValidAnswerValue(entry.answer) || answers.has(entry.id)) {
      throw new MinervaError("VALIDATION_FAILED", `Invalid staged answer for question ${entry.id}`);
    }
    answers.set(question.id, entry.answer);
  }
  return answers;
}

export function serializeQuestions(record: RunRecord, answers: Map<string, AnswerValue>): string {
  const pending = record.questions.filter((q) => q.status === "pending").map((q) =>
    answers.has(q.id) ? { ...q, answer: answers.get(q.id) } : q);
  return stringify({ run_id: record.run_id, pending, all: record.questions });
}

export function writeStagedFile(path: string, content: string): void {
  const temp = join(dirname(path), `.minerva-stage-${randomUUID()}`);
  writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

export function writePlanEdit(root: string, path: string, content: string): void {
  const parts = path.split(/[\\/]/);
  if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git" || part.includes(":"))) {
    throw new MinervaError("VALIDATION_FAILED", "Plan edit path must be relative to plan-state");
  }
  let current = root;
  mkdirSync(current, { recursive: true });
  for (const part of parts.slice(0, -1)) {
    if (!lstatSync(current).isDirectory()) {
      throw new MinervaError("VALIDATION_FAILED", "Plan edit path must use real directories");
    }
    current = join(current, part);
    try {
      mkdirSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  if (!lstatSync(current).isDirectory()) {
    throw new MinervaError("VALIDATION_FAILED", "Plan edit path must use real directories");
  }
  writeStagedFile(join(current, parts.at(-1)!), content);
}
