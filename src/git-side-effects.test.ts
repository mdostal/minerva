// git-side-effects.test.ts -- the one switch (PANT-2084) and what "off" guarantees: a run against
// an existing local checkout writes its plan, reports the files and their branch, and never runs a
// git command that talks to a remote. The network claim is checked for real: a recording `git`
// shim sits first on PATH and every invocation is inspected. No LLM driver, no network.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSeedRepo } from "./test-cli.ts";
import { GIT_SIDE_EFFECTS_VAR, gitSideEffects, gitSideEffectsEnabled } from "./git-side-effects.ts";
import { allocateRun, readRunRecord } from "./run-manager.ts";
import { checkAndMarkComplete, getOutput, type PlanArtifacts } from "./output-emitter.ts";
import { resolveLocalCheckout } from "./target-repo-signal.ts";
import { parkRun } from "./park.ts";
import { claimResume, restoreWorkspace } from "./resume-workspace.ts";
import { MinervaError } from "./errors.ts";

const NETWORK_VERBS = new Set(["clone", "fetch", "pull", "push", "ls-remote", "remote-update", "submodule"]);
const EPIC = "id: narrow-job-epic\ntitle: Narrow Job Epic\nstories:\n  - title: \"First story\"\n    id: nj-1\n";

let scratch: string;
let gitLog: string;
let savedPath: string | undefined;
let savedSwitch: string | undefined;
let savedHome: string | undefined;

const realGit = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// Every git invocation made while the shim is on PATH, as argv arrays.
function gitCalls(): string[][] {
  return readFileSync(gitLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

// The git subcommand of an argv: the first word that is not a global option or its value.
function subcommand(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-C" || a === "-c") i++;
    else if (!a.startsWith("-")) return a;
  }
  return "";
}

function networkCalls(): string[][] {
  return gitCalls().filter((argv) => NETWORK_VERBS.has(subcommand(argv)));
}

before(() => {
  scratch = mkdtempSync(join(tmpdir(), "minerva-git-side-effects-"));
  gitLog = join(scratch, "git-calls.jsonl");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const shimDir = join(scratch, "shim");
  mkdirSync(shimDir);
  // Records argv as one JSON array per line, then runs the real git unchanged.
  writeFileSync(
    join(shimDir, "git"),
    `#!/usr/bin/env node\n` +
      `const { appendFileSync } = require("node:fs");\n` +
      `const { spawnSync } = require("node:child_process");\n` +
      `appendFileSync(${JSON.stringify(gitLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n` +
      `const r = spawnSync(${JSON.stringify(real)}, process.argv.slice(2), { stdio: "inherit" });\n` +
      `process.exit(r.status ?? 1);\n`,
  );
  chmodSync(join(shimDir, "git"), 0o755);
  savedPath = process.env.PATH;
  savedSwitch = process.env[GIT_SIDE_EFFECTS_VAR];
  savedHome = process.env.MINERVA_HOME;
  process.env.PATH = `${shimDir}:${savedPath ?? ""}`;
  process.env.MINERVA_HOME = join(scratch, "home");
});

after(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.MINERVA_HOME;
  else process.env.MINERVA_HOME = savedHome;
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  process.env[GIT_SIDE_EFFECTS_VAR] = "off";
  writeFileSync(gitLog, "");
});

afterEach(() => {
  if (savedSwitch === undefined) delete process.env[GIT_SIDE_EFFECTS_VAR];
  else process.env[GIT_SIDE_EFFECTS_VAR] = savedSwitch;
});

// A checkout the way a runtime hands it over: cloned from a remote, sitting on a ticket branch,
// with a remote-tracking origin/dev. Then the remote moves on, so a fetch would be visible.
function checkoutWithRemote(): { checkout: string; bare: string; devAtCheckout: string; remoteDevNow: string } {
  const seed = createSeedRepo();
  const bare = mkdtempSync(join(scratch, "bare-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "dev", bare]);
  realGit(seed, "remote", "add", "origin", bare);
  realGit(seed, "push", "-q", "origin", "dev");
  const checkout = mkdtempSync(join(scratch, "checkout-"));
  execFileSync("git", ["clone", "-q", bare, checkout], { stdio: "pipe" });
  realGit(checkout, "checkout", "-q", "-b", "pant-1-some-ticket", "origin/dev");
  const devAtCheckout = realGit(checkout, "rev-parse", "origin/dev");
  writeFileSync(join(seed, "later.txt"), "merged after the runtime checked the repo out\n");
  realGit(seed, "add", "later.txt");
  realGit(seed, "commit", "-q", "-m", "later commit on dev");
  realGit(seed, "push", "-q", "origin", "dev");
  const remoteDevNow = realGit(bare, "rev-parse", "dev");
  rmSync(seed, { recursive: true, force: true });
  writeFileSync(gitLog, ""); // only what Minerva runs from here on counts
  return { checkout, bare, devAtCheckout, remoteDevNow };
}

test("the switch: explicit on/off wins, a typo fails, unset follows Pantheon mode", () => {
  assert.equal(gitSideEffects({ [GIT_SIDE_EFFECTS_VAR]: "off" }), "off");
  assert.equal(gitSideEffects({ [GIT_SIDE_EFFECTS_VAR]: " ON " }), "on");
  assert.throws(() => gitSideEffects({ [GIT_SIDE_EFFECTS_VAR]: "false" }), /must be "on" or "off"/);

  // Unset: off as soon as any Pantheon core-api URL is configured, on otherwise (standalone).
  assert.equal(gitSideEffects({}), "on");
  for (const name of ["MINERVA_PANTHEON_CORE_API_URL", "PANTHEON_CORE_API_URL", "PANTHEON_API_URL"]) {
    assert.equal(gitSideEffects({ [name]: "http://core-api:8000" }), "off", `${name} means Pantheon mode`);
  }
  // The explicit opt-in still wins in Pantheon mode, and an explicit off wins standalone.
  assert.equal(gitSideEffects({ PANTHEON_API_URL: "http://core-api:8000", [GIT_SIDE_EFFECTS_VAR]: "on" }), "on");
  assert.equal(gitSideEffectsEnabled({ PANTHEON_API_URL: "http://core-api:8000" }), false);
});

test("off: a run plans in the given checkout, reports the files and their branch, and runs no git network command", () => {
  const { checkout, bare, devAtCheckout, remoteDevNow } = checkoutWithRemote();
  assert.notEqual(devAtCheckout, remoteDevNow, "sanity: the remote moved after the checkout");

  const target = resolveLocalCheckout(checkout);
  assert.deepEqual({ localPath: target.localPath, cloned: target.cloned }, { localPath: checkout, cloned: false });

  const { run_id: runId } = allocateRun("an idea", target.localPath, undefined, "explicit");
  const record = readRunRecord(runId);
  assert.equal(record.workspace_kind, "worktree");
  // No fetch: the worktree starts from what the checkout already had, not from the moved remote.
  assert.equal(realGit(record.workspace_path, "rev-parse", "HEAD"), devAtCheckout);
  assert.equal(realGit(checkout, "rev-parse", "origin/dev"), devAtCheckout, "origin/dev was not refreshed");
  assert.equal(realGit(checkout, "rev-parse", "--abbrev-ref", "HEAD"), "pant-1-some-ticket", "the runtime's branch is untouched");

  // plugin-hive's /plan writes its epic into the workspace.
  const epicsDir = join(record.workspace_path, ".pHive", "epics");
  mkdirSync(epicsDir, { recursive: true });
  writeFileSync(join(epicsDir, "01-narrow-job-epic.yaml"), EPIC);
  assert.equal(checkAndMarkComplete(runId), true);

  const done = readRunRecord(runId);
  assert.equal(done.status, "complete");
  const artifacts = done.plan_artifacts as PlanArtifacts;
  assert.deepEqual(artifacts, {
    workspace_path: record.workspace_path,
    branch: `run/${runId}`,
    paths: [".pHive/epics/01-narrow-job-epic.yaml"],
    committed: false,
    pushed: false,
    git_side_effects: "off",
  });
  for (const rel of artifacts.paths) assert.ok(existsSync(join(artifacts.workspace_path, rel)), `${rel} exists`);
  const push = done.plan_push as { committed: boolean; pushed: boolean; branch: string | null; reason: string };
  assert.deepEqual({ committed: push.committed, pushed: push.pushed, branch: push.branch }, { committed: false, pushed: false, branch: `run/${runId}` });
  assert.match(push.reason, /git side effects are off/);

  // The ABI reports the same thing to whoever commits it.
  const out = getOutput({ run_id: runId });
  assert.deepEqual(out.plan_artifacts, artifacts);

  // Nothing was committed, nothing reached the remote.
  assert.equal(realGit(record.workspace_path, "rev-parse", "HEAD"), devAtCheckout, "no commit on the run branch");
  assert.match(realGit(record.workspace_path, "status", "--porcelain"), /\.pHive\//, "the plan is left uncommitted");
  assert.equal(realGit(bare, "for-each-ref", "--format=%(refname)"), "refs/heads/dev", "the remote has only dev");
  assert.equal(realGit(bare, "rev-parse", "dev"), remoteDevNow);

  assert.ok(gitCalls().length > 0, "sanity: the shim saw Minerva's git calls");
  assert.deepEqual(networkCalls(), [], "no clone/fetch/pull/push/ls-remote ran");
});

test("on: the same run fetches, commits and pushes (the standalone opt-in is unchanged)", () => {
  process.env[GIT_SIDE_EFFECTS_VAR] = "on";
  const { checkout, bare } = checkoutWithRemote();
  const { run_id: runId } = allocateRun("an idea", resolveLocalCheckout(checkout).localPath, undefined, "explicit");
  const record = readRunRecord(runId);
  const epicsDir = join(record.workspace_path, ".pHive", "epics");
  mkdirSync(epicsDir, { recursive: true });
  writeFileSync(join(epicsDir, "01-narrow-job-epic.yaml"), EPIC);
  assert.equal(checkAndMarkComplete(runId), true);

  const artifacts = readRunRecord(runId).plan_artifacts as PlanArtifacts;
  assert.deepEqual(
    { branch: artifacts.branch, paths: artifacts.paths, committed: artifacts.committed, pushed: artifacts.pushed, mode: artifacts.git_side_effects },
    { branch: `run/${runId}`, paths: [".pHive/epics/01-narrow-job-epic.yaml"], committed: true, pushed: true, mode: "on" },
  );
  assert.match(realGit(bare, "for-each-ref", "--format=%(refname)"), new RegExp(`refs/heads/run/${runId}`));
  const verbs = new Set(networkCalls().map(subcommand));
  assert.ok(verbs.has("fetch") && verbs.has("push"), `expected fetch and push, saw ${[...verbs].join(",")}`);
});

test("off: a slug or URL target is refused with the fix, and nothing is cloned", () => {
  const calls: string[][] = [];
  const runGit = (args: string[]): void => {
    calls.push(args);
  };
  for (const value of ["mdostal/minerva", "https://github.com/mdostal/minerva.git", "git@github.com:mdostal/minerva.git"]) {
    assert.throws(
      () => resolveLocalCheckout(value, runGit),
      (e: unknown) =>
        e instanceof Error &&
        /does not clone/.test(e.message) &&
        /multica repo checkout/.test(e.message) &&
        /--target-repo/.test(e.message) &&
        e.message.includes(GIT_SIDE_EFFECTS_VAR),
      value,
    );
  }
  // A local path is taken as given: no fetch, no branch update, no push.
  assert.equal(resolveLocalCheckout("/some/local/checkout", runGit).localPath, "/some/local/checkout");
  assert.deepEqual(calls, []);
  assert.deepEqual(networkCalls(), []);
});

test("off: parkRun refuses an explicit push, and resuming a pushed bundle is refused before any git call", () => {
  const isValidation = (re: RegExp) => (e: unknown) =>
    e instanceof MinervaError && e.code === "VALIDATION_FAILED" && re.test(e.message) && e.message.includes(GIT_SIDE_EFFECTS_VAR);
  assert.throws(() => parkRun({ run_id: "00000000-0000-4000-8000-000000000000", push: true }), isValidation(/push:true is not allowed/));
  const bundle = {} as Parameters<typeof restoreWorkspace>[0];
  assert.throws(() => restoreWorkspace(bundle), isValidation(/git clone/));
  assert.throws(() => claimResume("/nowhere", bundle), isValidation(/lease tag push/));
  assert.deepEqual(gitCalls(), []);
});
