// driver-selection.test.ts — wire-driver-selection story (swappable-driver epic)
//
// Fast, live-API-free tests for MINERVA_DRIVER's selection logic: spawn (default), forked
// (opt-in), and a loud failure for the retired subagent value or anything unrecognized.
//
// Also covers MINERVA_TURN_TIMEOUT_MS validation (post-merge hardening, 2026-07-26 production
// finding): CLAUDE_TIMEOUT_MS is computed unconditionally at driver.ts's module top level on
// every CLI invocation -- including a bare `capabilities` call -- so these are just as fast and
// live-API-free as the MINERVA_DRIVER tests above.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = join(__dirname, "..", "bin", "minerva.ts");

function runCliRaw(env: Record<string, string>): { stdout: string; stderr: string; status: number } {
  try {
    const stdout = execFileSync("npx", ["tsx", BIN], {
      input: JSON.stringify({ method: "capabilities" }),
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    return { stdout, stderr: "", status: 0 };
  } catch (e: any) {
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", status: e.status ?? 1 };
  }
}

test("MINERVA_DRIVER unset selects SpawnDriver by default -- the process starts and responds normally", () => {
  const result = runCliRaw({});
  assert.equal(result.status, 0);
  assert.match(result.stdout, /abi_version/);
});

test("MINERVA_DRIVER=spawn explicitly selects SpawnDriver -- process starts and responds normally", () => {
  const result = runCliRaw({ MINERVA_DRIVER: "spawn" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /abi_version/);
});

// PANT-2082: SubagentDriver waited on a timed `claude agents --json` loop, which the operator's
// no-polling rule forbids, and the claude CLI offers no completion event to wait on instead. It
// is retired: selecting it fails loudly and names what to use, never a silent fallback to spawn.
test("MINERVA_DRIVER=subagent fails loudly -- the driver was retired, with no silent fallback", () => {
  const result = runCliRaw({ MINERVA_DRIVER: "subagent" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /MINERVA_DRIVER/);
  assert.match(result.stderr, /subagent/);
  assert.match(result.stderr, /retired/);
  assert.match(result.stderr, /spawn/);
});

// wire-forked-driver-selection story (forked-driver-integration epic): forked is opt-in only,
// same "fail loudly on unrecognized value, default stays spawn" pattern. The actual claim that ForkedHiveDriver satisfies the driver contract end-to-end is
// proven separately by real-forked-hive-driver.test.ts and deadline-renewal-ownership.test.ts
// (live, --plugin-dir) -- this is just the selection wiring, live-API-free.
test("MINERVA_DRIVER=forked selects ForkedHiveDriver -- process starts and responds normally", () => {
  const result = runCliRaw({ MINERVA_DRIVER: "forked" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /abi_version/);
});

test("MINERVA_DRIVER set to an unrecognized value fails loudly at startup -- never silently falls back or guesses", () => {
  const result = runCliRaw({ MINERVA_DRIVER: "bogus" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /MINERVA_DRIVER/);
  assert.match(result.stderr, /bogus/);
  assert.match(result.stderr, /forked/);
});

test("MINERVA_TURN_TIMEOUT_MS unset uses the default -- the process starts and responds normally", () => {
  const result = runCliRaw({});
  assert.equal(result.status, 0);
  assert.match(result.stdout, /abi_version/);
});

test("MINERVA_TURN_TIMEOUT_MS set to a valid positive number is accepted -- process starts and responds normally", () => {
  const result = runCliRaw({ MINERVA_TURN_TIMEOUT_MS: "300000" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /abi_version/);
});

for (const bad of ["0", "-5000", "not-a-number", ""]) {
  test(`MINERVA_TURN_TIMEOUT_MS="${bad}" fails loudly at startup -- never silently falls back or guesses`, () => {
    const result = runCliRaw({ MINERVA_TURN_TIMEOUT_MS: bad });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /MINERVA_TURN_TIMEOUT_MS/);
  });
}
