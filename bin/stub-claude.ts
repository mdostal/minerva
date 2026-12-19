#!/usr/bin/env tsx
// stub-claude.ts — fake `claude` CLI for tests that run without real auth.
// Simulates just enough of the claude CLI surface for Minerva's test suite:
//   claude -p --output-format json ... PROMPT              → classification JSON TurnResult

import { randomUUID } from "node:crypto";

// Derive a scripted question from the prompt text.
function deriveQuestion(prompt: string): string {
  if (prompt.toLowerCase().includes("fruit")) return "What is your favorite fruit?";
  const answerMatch = prompt.match(/My answer:\s*(\w+)/);
  if (answerMatch && answerMatch[1]) return `Would you like a ${answerMatch[1]}-flavored recipe?`;
  return "What information do you need?";
}

function makeClassificationJson(question: string): string {
  return JSON.stringify({
    question,
    suggested_channel: "human",
    confidence: 0.9,
    reason: "Human input required",
  });
}

function emitTurnResult(sessionId: string, result: string): void {
  process.stdout.write(
    JSON.stringify({ session_id: sessionId, result, is_error: false, stop_reason: "end_turn" }) +
      "\n",
  );
}

const args = process.argv.slice(2);

// ── claude -p ... PROMPT ──────────────────────────────────────────────────────
if (args[0] === "-p") {
  const prompt = args[args.length - 1] ?? "";

  // Special SIGINT-harness behavior: hang indefinitely when prompt contains "Marker:"
  // The test process kills us via SIGKILL after reading DISPATCHED:<id> from the harness.
  if (prompt.includes("Marker:")) {
    setInterval(() => {}, 1000); // keep event loop alive; never resolve
    // no process.exit() — we hang until killed
  } else if (prompt === "ping") {
    // Auth probe
    emitTurnResult(randomUUID(), "pong");
    process.exit(0);
  } else {
    const resumeIdx = args.indexOf("--resume");
    const sessionIdIdx = args.indexOf("--session-id");

    if (resumeIdx !== -1) {
      // Resume with an answer from the human / follow-up turn.
      emitTurnResult(randomUUID(), makeClassificationJson(deriveQuestion(prompt)));
      process.exit(0);
    } else {
      // Fresh session (--session-id or no session flag).
      const sessionId =
        sessionIdIdx !== -1 && args[sessionIdIdx + 1] ? (args[sessionIdIdx + 1] as string) : randomUUID();
      const question = deriveQuestion(prompt);
      emitTurnResult(sessionId, makeClassificationJson(question));
      process.exit(0);
    }
  }
} else {
  process.stderr.write(`stub-claude: unrecognized args: ${args.join(" ")}\n`);
  process.exit(1);
}
