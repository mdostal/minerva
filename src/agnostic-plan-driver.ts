// agnostic-plan-driver.ts — runner-agnostic PLAN driver.
//
// Minerva's planning turn drives plugin-hive's `/plugin-hive:plan` DECOMPOSE skill. That skill
// is a Claude-Code slash command: non-Claude runtimes never load it, so they IMPLEMENT instead
// of DECOMPOSE and write zero `.pHive` YAML — coupling planning to a Claude balance.
//
// This driver removes that coupling. It asks Pantheon core-api which runtime should serve planning
// (`POST /api/route/select`, task_type "planning") and, when that runtime is NOT claude, spawns the
// ported entrypoint (plugin-hive `hive/agnostic/plan-agnostic.mjs`) which feeds the identical
// DECOMPOSE contract to the routed runtime (gemini/codex via opencode) and lets it WRITE the
// `.pHive/epics/<id>/epic.yaml` + `stories/*.yaml` that output-emitter files to Multica.
//
// BULLETPROOF CLAUDE FALLBACK: resolveAgnosticPlanDriver() returns null on ANY doubt — feature
// off, test mode, Heimdall unreachable, route is claude/absent, the ported CLI missing, or
// opencode missing. A null result means the caller keeps the built-in claude SpawnDriver, so
// planning NEVER breaks on an unavailable route or port.

import { spawn, execFileSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { TurnTimeoutError, primeSpawnCredential, resolveClaudeSpawnEnv, type Driver, type DriverInput, type DriverResult } from "./driver.ts";
import { resolvePantheonCoreApiUrl } from "./pantheon-core-api.ts";
import { withOperatorToken } from "./operator-token.ts";

const ROUTE_TIMEOUT_MS = Number(process.env.MINERVA_PLAN_ROUTE_TIMEOUT_MS ?? 2000);
const TURN_TIMEOUT_MS = Number(process.env.MINERVA_TURN_TIMEOUT_MS ?? 600_000);

export interface PlanningRoute {
  runtime: string;
  model: string;
}

/** Env var that names the ported planner CLI (plugin-hive `hive/agnostic/plan-agnostic.mjs`). */
export const AGNOSTIC_PLAN_CLI_ENV = "HIVE_PLAN_AGNOSTIC_CLI";

const AGNOSTIC_PLAN_CLI_REL = ["hive", "agnostic", "plan-agnostic.mjs"];

/**
 * Where an installed plugin-hive may carry the ported CLI: the plugin install dir and the
 * versioned plugin cache under `~/.claude/plugins` (newest version first). These are install
 * paths; no developer checkout is ever searched -- point HIVE_PLAN_AGNOSTIC_CLI at one instead.
 */
function installedPluginCandidates(): string[] {
  const pluginsDir = join(homedir(), ".claude", "plugins");
  const candidates = [join(pluginsDir, "plugin-hive", ...AGNOSTIC_PLAN_CLI_REL)];
  const cacheDir = join(pluginsDir, "cache", "plugin-hive", "plugin-hive");
  let versions: string[] = [];
  try {
    versions = readdirSync(cacheDir).sort((x, y) => y.localeCompare(x, undefined, { numeric: true }));
  } catch {
    // no versioned cache on this host
  }
  for (const version of versions) candidates.push(join(cacheDir, version, ...AGNOSTIC_PLAN_CLI_REL));
  return candidates;
}

export type AgnosticPlanCliResolution =
  | { path: string; source: "env" | "installed-plugin" }
  | { path: null; message: string; checked_paths: string[] };

/**
 * Resolve the ported planner CLI: HIVE_PLAN_AGNOSTIC_CLI first, then the installed plugin-hive.
 * An env var that is set but points at a missing file does NOT fall through to the installed
 * plugin -- the operator named a path, so a typo is reported rather than masked. On failure the
 * message names the env var.
 */
export function resolveAgnosticPlanCli(): AgnosticPlanCliResolution {
  // Resolve every hit to its REAL path (following symlinks). The ported CLI guards its main()
  // on `fileURLToPath(import.meta.url) === process.argv[1]`. Node resolves import.meta.url
  // THROUGH symlinks, but process.argv[1] keeps whatever path we spawn it with, so invoking the
  // CLI via a symlinked directory makes that guard FALSE: main() never runs, the CLI exits 0
  // with empty stdout, no .pHive plan is written, and the run parks with 0 stories.
  // Canonicalizing here makes the spawned argv[1] the realpath, so the guard holds and the
  // planner actually runs.
  const canon = (p: string): string | null => {
    if (!existsSync(p)) return null;
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const override = process.env[AGNOSTIC_PLAN_CLI_ENV];
  if (override) {
    const r = canon(override);
    if (r) return { path: r, source: "env" };
    return {
      path: null,
      message: `Agnostic planner CLI not found: ${AGNOSTIC_PLAN_CLI_ENV}=${override} does not exist. Set ${AGNOSTIC_PLAN_CLI_ENV} to the path of plugin-hive's hive/agnostic/plan-agnostic.mjs.`,
      checked_paths: [override],
    };
  }
  const candidates = installedPluginCandidates();
  for (const p of candidates) {
    const r = canon(p);
    if (r) return { path: r, source: "installed-plugin" };
  }
  return {
    path: null,
    message: `Agnostic planner CLI not found: ${AGNOSTIC_PLAN_CLI_ENV} is unset and no installed plugin-hive carries hive/agnostic/plan-agnostic.mjs. Set ${AGNOSTIC_PLAN_CLI_ENV} to the path of plugin-hive's hive/agnostic/plan-agnostic.mjs.`,
    checked_paths: candidates,
  };
}

/** Path of the ported CLI, or null (with one structured WARN line on stderr) when unresolved. */
export function agnosticPlanCliPath(): string | null {
  const resolved = resolveAgnosticPlanCli();
  if (resolved.path !== null) return resolved.path;
  // Silent-null-fallback observability (PAN-7734 starved a build lane before anyone noticed
  // this): one structured JSON line to stderr, naming the env var and every path checked, so a
  // real deployment can grep/alert on this instead of the fallback being invisible.
  process.stderr.write(
    JSON.stringify({
      level: "warn",
      event: "agnostic_plan_cli_unresolved",
      message: resolved.message,
      env_var: AGNOSTIC_PLAN_CLI_ENV,
      checked_paths: resolved.checked_paths,
    }) + "\n",
  );
  return null;
}

function opencodeAvailable(): boolean {
  const bin = process.env.OPENCODE_BIN ?? "opencode";
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Ask Pantheon's core-api route facade which runtime serves planning. Routes through
 * POST /api/route/select (never directly to Heimdall). Fail-open: any network/parse/timeout
 * error, a non-200, or a malformed body yields null (→ claude fallback upstream).
 */
export async function resolvePlanningRoute(): Promise<PlanningRoute | null> {
  const baseUrl = resolvePantheonCoreApiUrl();
  if (!baseUrl) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ROUTE_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/route/select`, {
      method: "POST",
      headers: await withOperatorToken({ "content-type": "application/json" }),
      body: JSON.stringify({ task_id: randomUUID(), task_type: "planning" }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    const runtime = typeof body.runtime === "string" ? body.runtime : null;
    const model = typeof body.model === "string" ? body.model : null;
    if (!runtime || !model) return null;
    return { runtime, model };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve an AgnosticPlanDriver, or null to keep the built-in claude driver. Null on: feature
 * off, test mode, unreachable/claude route, missing ported CLI, or missing opencode.
 */
export async function resolveAgnosticPlanDriver(): Promise<AgnosticPlanDriver | null> {
  if (process.env.MINERVA_PLAN_AGNOSTIC === "off") return null;
  // Test seam: the automated suite injects a fake driver and swaps the drive prompt; never reach
  // for the network or a real runtime there. Byte-identical to pre-existing behavior in tests.
  if (process.env.MINERVA_TEST_DRIVE_PROMPT) return null;

  const route = await resolvePlanningRoute();
  if (!route) return null;
  if (route.runtime.toLowerCase() === "claude" || route.runtime.toLowerCase() === "anthropic") return null;

  const cli = agnosticPlanCliPath();
  if (!cli) return null;
  if (!opencodeAvailable()) return null;

  return new AgnosticPlanDriver(route.runtime, route.model, cli);
}

/** Reconstruct a driver from persisted run-record fields (used on continuation turns). */
export function agnosticPlanDriverFromRecord(runtime: string, model: string): AgnosticPlanDriver | null {
  const cli = agnosticPlanCliPath();
  if (!cli) return null;
  return new AgnosticPlanDriver(runtime, model, cli);
}

export class AgnosticPlanDriver implements Driver {
  constructor(
    public readonly runtime: string,
    public readonly model: string,
    private readonly cliPath: string,
  ) {}

  async runTurn(input: DriverInput): Promise<DriverResult> {
    const { cwd, sessionId, prompt } = input;
    // First turn: prompt is the idea → --idea (CLI wraps it in the DECOMPOSE contract).
    // Continuation turn: --session <id> --prompt <raw> continues the same runtime session.
    const turnArgs = sessionId
      ? ["--session", sessionId, "--prompt", prompt]
      : ["--idea", prompt];
    const args = [
      this.cliPath,
      "--runtime",
      this.runtime,
      "--model",
      this.model,
      "--cwd",
      cwd,
      ...turnArgs,
    ];

    // The CLI spawns the runtime itself, so it needs the same credential a direct claude child
    // gets (PANT-1169): without it, a claude runtime inside the Multica runtime is not logged in.
    await primeSpawnCredential({ cli: this.runtime, model: this.model });
    const env = resolveClaudeSpawnEnv();

    const stdout = await new Promise<string>((resolve, reject) => {
      // Spawn via the current node binary so PATH/interpreter resolution never bites.
      const child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env });
      let out = "";
      let err = "";
      // See driver.ts's TurnTimeoutError -- same "our own timer, not an external signal" flag
      // so a turn that just ran long (goblin PAN-7572) is retryable, distinct from a genuine
      // crash.
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, TURN_TIMEOUT_MS);
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        if (signal) {
          if (timedOut) {
            return reject(new TurnTimeoutError(`plan-agnostic did not complete within ${TURN_TIMEOUT_MS}ms and was killed`, TURN_TIMEOUT_MS));
          }
          return reject(new Error(`plan-agnostic killed by ${signal}${err ? `: ${err.slice(-500)}` : ""}`));
        }
        if (code !== 0) return reject(new Error(`plan-agnostic exited ${code}${err ? `: ${err.slice(-500)}` : ""}`));
        resolve(out);
      });
    });

    // The CLI prints one JSON line: {"session_id": "...", "result": "..."}.
    const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "{}";
    const parsed = JSON.parse(line) as { session_id?: string | null; result?: string };
    return {
      session_id: parsed.session_id ?? "",
      raw_result: parsed.result ?? "",
      route: { cli: this.runtime, model: this.model },
    };
  }
}
