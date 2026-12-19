// minerva-plan.test.ts -- the headless planner has no push of its own (PANT-2084).
//
// bin/minerva-plan.ts used to carry a second copy of the plan commit+push (commitWorkspace /
// pushWorkspace behind --commit/--push). There is one code path now, in src/, behind
// MINERVA_GIT_SIDE_EFFECTS. These tests keep it that way and drive the real CLI as a subprocess
// for the parts that need no model call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "bin", "minerva-plan.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

// A git argv literal whose subcommand talks to a remote: ["clone", ...], [..., "push", ...].
const NETWORK_VERB = /"(clone|fetch|pull|push|ls-remote)"/;

function sourceFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const rel = join(dir, name);
    if (statSync(join(ROOT, rel)).isDirectory()) return sourceFiles(rel);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [rel] : [];
  });
}

function runCli(args: string[], env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const home = mkdtempSync(join(tmpdir(), "minerva-plan-cli-"));
  try {
    const r = spawnSync(TSX, [CLI, ...args], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, MINERVA_HOME: home, ...env },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("bin/minerva-plan.ts runs no git command of its own", () => {
  const source = readFileSync(CLI, "utf8");
  assert.doesNotMatch(source, /node:child_process/, "it does not spawn anything itself");
  assert.doesNotMatch(source, NETWORK_VERB, "no clone/fetch/push argv");
  assert.doesNotMatch(source, /\b(commitWorkspace|pushWorkspace)\b/, "the duplicate commit/push helpers are gone");
});

test("every source file that runs a git network command asks the one switch", () => {
  const networked = [...sourceFiles("src"), ...sourceFiles("bin")].filter((rel) => {
    const code = readFileSync(join(ROOT, rel), "utf8").replace(/^\s*\/\/.*$/gm, "");
    return NETWORK_VERB.test(code);
  });
  // The complete list. A new file here needs the switch too; a file leaving it is fine.
  assert.deepEqual(networked.sort(), [
    "src/output-emitter.ts",
    "src/park.ts",
    "src/resume-workspace.ts",
    "src/run-manager.ts",
    "src/target-repo-signal.ts",
  ]);
  for (const rel of networked) {
    const source = readFileSync(join(ROOT, rel), "utf8");
    assert.match(source, /from "\.\/git-side-effects\.ts"/, `${rel} imports the switch`);
    assert.match(source, /gitSideEffectsEnabled\(\)/, `${rel} checks the switch`);
  }
});

test("off: minerva-plan refuses a slug target before planning, and says how to fix it", () => {
  const r = runCli(["--idea", "x", "--target-repo", "mdostal/minerva", "--json"], { MINERVA_GIT_SIDE_EFFECTS: "off" });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /does not clone/);
  assert.match(r.stderr, /multica repo checkout/);
  assert.equal(r.stdout, "", "no run was started");
});

test("Pantheon mode alone (core-api URL set, switch unset) turns cloning off", () => {
  const env = { ...process.env, PANTHEON_API_URL: "http://127.0.0.1:9" } as Record<string, string>;
  delete env.MINERVA_GIT_SIDE_EFFECTS;
  const home = mkdtempSync(join(tmpdir(), "minerva-plan-cli-"));
  try {
    const r = spawnSync(TSX, [CLI, "--idea", "x", "--target-repo", "mdostal/minerva"], {
      encoding: "utf8",
      timeout: 60_000,
      // NODE_OPTIONS would re-import tests/setup/git-side-effects-on.mjs and set the switch.
      env: { ...env, MINERVA_HOME: home, NODE_OPTIONS: "" },
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /does not clone/);
    assert.match(r.stderr, /Pantheon mode/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("--help documents the switch and no longer offers a push", () => {
  const r = runCli(["--help"], {});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /MINERVA_GIT_SIDE_EFFECTS=on\|off/);
  assert.match(r.stdout, /--commit, --push\s+deprecated, ignored/);
});
