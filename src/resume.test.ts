import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { __setDriverForTest, startRun } from "./kickoff-engine.ts";
import { defaultParkDir, parkRun } from "./park.ts";
import { claimResume, readResumeBundle, restoreWorkspace } from "./resume-workspace.ts";
import { readRunRecord } from "./run-manager.ts";
import { createSeedRepo } from "./test-cli.ts";
import { MinervaError } from "./errors.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
}

test("a copied park bundle resumes in another process and checkout with or without its session", async () => {
  const root = mkdtempSync(join(tmpdir(), "minerva-resume-test-"));
  const seed = createSeedRepo();
  const previousHome = process.env.MINERVA_HOME;
  const previousDriver = __setDriverForTest({
    async runTurn() {
      return {
        session_id: "first-session",
        raw_result: JSON.stringify({
          question: "Which storage engine?", suggested_channel: "human", confidence: 0.2, reason: "design choice",
        }),
      };
    },
  });
  try {
    const remote = join(root, "remote.git");
    git(root, "init", "-q", "--bare", remote);
    git(seed, "remote", "add", "origin", remote);
    git(seed, "push", "-q", "origin", "dev");
    process.env.MINERVA_HOME = join(root, "first-home");
    const { run_id } = await startRun({ idea: "plan a notebook", target_repo: seed, defaults: { mode: "off" } });
    const id = run_id as string;
    const record = readRunRecord(id);
    writeFileSync(join(record.state_path, "draft.md"), "parked draft");
    const parked = parkRun({ run_id: id });
    const childScript = `
      import assert from "node:assert/strict";
      import { execFileSync } from "node:child_process";
      import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { resumeRun, __setDriverForTest } from "./src/kickoff-engine.ts";
      import { readRunRecord, readTranscript } from "./src/run-manager.ts";
      const [id, mode, sha, sourceWorkspace] = process.argv.slice(1);
      const sessions = [];
      __setDriverForTest({
        async runTurn(input) {
          sessions.push(input.sessionId);
          assert.notEqual(input.cwd, sourceWorkspace);
          assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: input.cwd, encoding: "utf8" }).trim(), sha);
          assert.equal(readFileSync(join(input.cwd, ".pHive/draft.md"), "utf8"), "parked draft");
          assert.ok(readRunRecord(id).claimed_by);
          if (mode === "replay" && input.sessionId) throw new Error("No conversation found with session ID: first-session");
          if (mode === "replay") {
            assert.match(input.prompt, /plan a notebook/);
            assert.match(input.prompt, /Which storage engine/);
            assert.match(input.prompt, /Supplied answer: SQLite/);
          } else assert.equal(input.prompt, "SQLite");
          const epic = join(input.cwd, ".pHive", "epics", "notebook");
          mkdirSync(join(epic, "stories"), { recursive: true });
          writeFileSync(join(epic, "epic.yaml"), "id: notebook\\ntitle: Notebook\\n");
          writeFileSync(join(epic, "stories", "storage.yaml"), "id: storage\\ntitle: SQLite\\ndepends_on: []\\n");
          return { session_id: "continued", raw_result: "done" };
        },
      });
      const result = await resumeRun({ run_id: id, channel: "human", answers: [{ question_id: "q-1", answer: "SQLite" }] });
      assert.equal(result.status, "complete");
      assert.equal(result.resumed_from, mode);
      assert.deepEqual(sessions, mode === "replay" ? ["first-session", null] : ["first-session"]);
      assert.equal(readRunRecord(id).claimed_by, undefined);
      const { entries } = readTranscript(id);
      assert.equal(entries.length, 2);
      if (mode === "replay") assert.equal(entries[1].answer, "SQLite");
      console.log(JSON.stringify({ ...result, pid: process.pid }));
    `;

    const bundle = readResumeBundle({ bundle: parked.bundle_path });
    const restored = restoreWorkspace(bundle);
    try {
      const oldLease = claimResume(restored.repo, bundle);
      assert.throws(() => claimResume(restored.repo, bundle), (err) => err instanceof MinervaError && err.code === "NOT_READY");
      const newLease = claimResume(restored.repo, { ...bundle, force: true });
      assert.throws(() => oldLease.release(), /stale info/);
      assert.throws(() => claimResume(restored.repo, bundle), (err) => err instanceof MinervaError && err.code === "NOT_READY");
      newLease.release();
    } finally {
      restored.discard();
    }

    for (const mode of ["session", "replay"]) {
      const home = join(root, mode);
      process.env.MINERVA_HOME = home;
      const copy = defaultParkDir(id);
      cpSync(parked.bundle_path, copy, { recursive: true });
      const output = execFileSync(process.execPath, [
        "--import", "tsx", "--input-type=module", "-e", childScript, id, mode, parked.workspace.head_sha, record.workspace_path,
      ], { encoding: "utf8", timeout: 30_000, env: { ...process.env, MINERVA_HOME: home } });
      const result = JSON.parse(output.trim().split("\n").at(-1)!);
      assert.notEqual(result.pid, process.pid);
      const resumed = readRunRecord(id);
      assert.equal(readFileSync(join(resumed.state_path, "epics", "notebook", "stories", "storage.yaml"), "utf8").includes("SQLite"), true);
      assert.equal(existsSync(join(resumed.workspace_path, ".git")), true);
    }
  } finally {
    __setDriverForTest(previousDriver);
    if (previousHome === undefined) delete process.env.MINERVA_HOME;
    else process.env.MINERVA_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
    rmSync(seed, { recursive: true, force: true });
  }
});
