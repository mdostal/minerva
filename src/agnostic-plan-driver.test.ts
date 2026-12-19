// agnostic-plan-driver.test.ts — hermetic tests for the runner-agnostic PLAN driver.
// No network, no real runtime: AgnosticPlanDriver is pointed at a tiny fake CLI that echoes
// back its argv + a canned {session_id, result} line, so we assert the arg adapter and the
// output parsing without spawning gemini/claude.

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AgnosticPlanDriver,
  agnosticPlanCliPath,
  agnosticPlanDriverFromRecord,
  resolveAgnosticPlanCli,
  resolveAgnosticPlanDriver,
  resolvePlanningRoute,
  type PlanningRoute,
} from "./agnostic-plan-driver.ts";

// A fake plan-agnostic CLI: writes its argv to $FAKE_ARGV_OUT, prints the canned result line.
function writeFakeCli(): { cliPath: string; argvOut: string } {
  const dir = mkdtempSync(join(tmpdir(), "agnostic-cli-"));
  const cliPath = join(dir, "fake-plan-agnostic.mjs");
  const argvOut = join(dir, "argv.json");
  writeFileSync(
    cliPath,
    [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(argvOut)}, JSON.stringify(process.argv.slice(2)));`,
      "process.stdout.write('some log noise\\n');",
      "process.stdout.write(JSON.stringify({ session_id: 'ses_fake', result: 'PLAN_WRITTEN epic=x stories=3' }) + '\\n');",
    ].join("\n"),
  );
  return { cliPath, argvOut };
}

test("AgnosticPlanDriver initial turn passes --idea and parses {session_id, result}", async () => {
  assert.equal(typeof resolvePlanningRoute, "function");
  assert.equal(typeof resolveAgnosticPlanDriver, "function");
  assert.equal(typeof agnosticPlanDriverFromRecord, "function");
  assert.equal(typeof agnosticPlanCliPath, "function");
  const route: PlanningRoute = { runtime: "gemini", model: "google/gemini-3.1-pro-preview" };
  const { cliPath, argvOut } = writeFakeCli();
  const d = new AgnosticPlanDriver(route.runtime, route.model, cliPath);
  const res = await d.runTurn({ cwd: tmpdir(), sessionId: null, prompt: "Add CSV export" });
  assert.equal(res.session_id, "ses_fake");
  assert.match(res.raw_result, /PLAN_WRITTEN epic=x stories=3/);
  const argv = JSON.parse((await import("node:fs")).readFileSync(argvOut, "utf8"));
  assert.deepEqual(argv, [
    "--runtime", "gemini",
    "--model", "google/gemini-3.1-pro-preview",
    "--cwd", tmpdir(),
    "--idea", "Add CSV export",
  ]);
});

test("AgnosticPlanDriver continuation turn passes --session and --prompt (same runtime session)", async () => {
  const { cliPath, argvOut } = writeFakeCli();
  const d = new AgnosticPlanDriver("gemini", "google/gemini-3.1-pro-preview", cliPath);
  await d.runTurn({ cwd: tmpdir(), sessionId: "ses_prev", prompt: "yes proceed" });
  const argv = JSON.parse((await import("node:fs")).readFileSync(argvOut, "utf8"));
  assert.ok(argv.includes("--session"));
  assert.equal(argv[argv.indexOf("--session") + 1], "ses_prev");
  assert.equal(argv[argv.indexOf("--prompt") + 1], "yes proceed");
  assert.ok(!argv.includes("--idea"));
});

test("AgnosticPlanDriver surfaces a non-zero CLI exit as a thrown error (fallback-visible)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agnostic-cli-fail-"));
  const cliPath = join(dir, "fail.mjs");
  writeFileSync(cliPath, "process.stderr.write('boom\\n'); process.exit(3);");
  const d = new AgnosticPlanDriver("gemini", "m", cliPath);
  await assert.rejects(() => d.runTurn({ cwd: "/tmp", sessionId: null, prompt: "x" }), /exited 3/);
});

test("resolveAgnosticPlanDriver returns null in test mode (bulletproof claude fallback)", async () => {
  const prev = process.env.MINERVA_TEST_DRIVE_PROMPT;
  process.env.MINERVA_TEST_DRIVE_PROMPT = "synthetic";
  try {
    assert.equal(await resolveAgnosticPlanDriver(), null);
  } finally {
    if (prev === undefined) delete process.env.MINERVA_TEST_DRIVE_PROMPT;
    else process.env.MINERVA_TEST_DRIVE_PROMPT = prev;
  }
});

test("resolveAgnosticPlanDriver returns null when feature is off", async () => {
  const prev = process.env.MINERVA_PLAN_AGNOSTIC;
  process.env.MINERVA_PLAN_AGNOSTIC = "off";
  try {
    assert.equal(await resolveAgnosticPlanDriver(), null);
  } finally {
    if (prev === undefined) delete process.env.MINERVA_PLAN_AGNOSTIC;
    else process.env.MINERVA_PLAN_AGNOSTIC = prev;
  }
});

// Run `fn` with HOME pointed at a fresh empty temp dir (so nothing installed on the host can be
// found) and HIVE_PLAN_AGNOSTIC_CLI set/unset, capturing stderr.
function withCliEnv<T>(override: string | undefined, fn: (fakeHome: string) => T): { result: T; stderr: string; fakeHome: string } {
  const previousHome = process.env.HOME;
  const previousOverride = process.env.HIVE_PLAN_AGNOSTIC_CLI;
  const fakeHome = mkdtempSync(join(tmpdir(), "agnostic-cli-no-home-"));
  process.env.HOME = fakeHome;
  if (override === undefined) delete process.env.HIVE_PLAN_AGNOSTIC_CLI;
  else process.env.HIVE_PLAN_AGNOSTIC_CLI = override;

  const originalWrite = process.stderr.write.bind(process.stderr);
  const chunks: string[] = [];
  process.stderr.write = ((chunk: unknown) => {
    chunks.push(typeof chunk === "string" ? chunk : String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: fn(fakeHome), stderr: chunks.join(""), fakeHome };
  } finally {
    process.stderr.write = originalWrite;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousOverride === undefined) delete process.env.HIVE_PLAN_AGNOSTIC_CLI;
    else process.env.HIVE_PLAN_AGNOSTIC_CLI = previousOverride;
  }
}

function writeInstalledCli(dir: string): string {
  const cliDir = join(dir, "hive", "agnostic");
  mkdirSync(cliDir, { recursive: true });
  const cli = join(cliDir, "plan-agnostic.mjs");
  writeFileSync(cli, "// fake\n");
  return realpathSync(cli);
}

test("agnosticPlanCliPath: unresolved -> null plus exactly one structured WARN line that names HIVE_PLAN_AGNOSTIC_CLI and the installed-plugin path checked", () => {
  const { result, stderr, fakeHome } = withCliEnv(undefined, () => agnosticPlanCliPath());
  assert.equal(result, null);

  const lines = stderr.split("\n").filter((l) => l.trim().length > 0);
  assert.equal(lines.length, 1, `expected exactly one stderr line, got: ${JSON.stringify(lines)}`);
  const parsed = JSON.parse(lines[0] as string);
  assert.equal(String(parsed.level).toLowerCase(), "warn");
  assert.equal(parsed.event, "agnostic_plan_cli_unresolved");
  assert.match(parsed.message, /HIVE_PLAN_AGNOSTIC_CLI/);
  assert.deepEqual(parsed.checked_paths, [
    join(fakeHome, ".claude", "plugins", "plugin-hive", "hive", "agnostic", "plan-agnostic.mjs"),
  ]);
});

test("resolveAgnosticPlanCli never searches a developer checkout (PANT-2083)", () => {
  // A CLI sitting in the old laptop locations must NOT be picked up.
  const { result } = withCliEnv(undefined, (fakeHome) => {
    for (const dir of ["code", "Code"]) {
      for (const repo of ["plugin-hive-fork-dev", "plugin-hive-fork"]) writeInstalledCli(join(fakeHome, dir, repo));
    }
    return resolveAgnosticPlanCli();
  });
  assert.equal(result.path, null);
  assert.ok(result.path === null && !result.checked_paths.some((p) => /plugin-hive-fork/.test(p)));
});

test("resolveAgnosticPlanCli: HIVE_PLAN_AGNOSTIC_CLI wins over an installed plugin", () => {
  const { cliPath } = writeFakeCli();
  const { result } = withCliEnv(cliPath, (fakeHome) => {
    writeInstalledCli(join(fakeHome, ".claude", "plugins", "plugin-hive"));
    return resolveAgnosticPlanCli();
  });
  assert.deepEqual(result, { path: realpathSync(cliPath), source: "env" });
});

test("resolveAgnosticPlanCli: a set HIVE_PLAN_AGNOSTIC_CLI that does not exist fails by name, without falling through to the installed plugin", () => {
  const { result } = withCliEnv("/does/not/exist/plan-agnostic.mjs", (fakeHome) => {
    writeInstalledCli(join(fakeHome, ".claude", "plugins", "plugin-hive"));
    return resolveAgnosticPlanCli();
  });
  assert.equal(result.path, null);
  assert.ok(result.path === null && /HIVE_PLAN_AGNOSTIC_CLI=\/does\/not\/exist\/plan-agnostic\.mjs does not exist/.test(result.message));
});

test("resolveAgnosticPlanCli: finds the installed plugin dir, else the newest versioned plugin cache", () => {
  const installed = withCliEnv(undefined, (fakeHome) => {
    const expected = writeInstalledCli(join(fakeHome, ".claude", "plugins", "plugin-hive"));
    return { expected, resolved: resolveAgnosticPlanCli() };
  }).result;
  assert.deepEqual(installed.resolved, { path: installed.expected, source: "installed-plugin" });

  const cached = withCliEnv(undefined, (fakeHome) => {
    const cache = join(fakeHome, ".claude", "plugins", "cache", "plugin-hive", "plugin-hive");
    writeInstalledCli(join(cache, "2.9.0"));
    const expected = writeInstalledCli(join(cache, "2.15.0"));
    return { expected, resolved: resolveAgnosticPlanCli() };
  }).result;
  assert.deepEqual(cached.resolved, { path: cached.expected, source: "installed-plugin" });
});
