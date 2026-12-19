#!/usr/bin/env -S npx tsx
// bin/minerva — Minerva's CLI entrypoint, speaking the Pantheon subprocess ABI
// (JSON-over-stdio, {method,params} -> {result}/{error}, fresh process per call, exit 0/1).
// See docs/architecture.md AD-1.

import { dispatch } from "../src/dispatch.ts";
import { submitAnswers } from "../src/kickoff-engine.ts";
import { getRunStatus, type Channel } from "../src/run-manager.ts";
import { getOutput, type CompletedEpic } from "../src/output-emitter.ts";
import { fileAllStoriesToMultica } from "../src/plan-runner.ts";
import { runStdioServer } from "../src/mcp-server.ts";
import { readAnswersFile } from "../src/answers-file.ts";
import { MinervaError } from "../src/errors.ts";
import { settleRunEvents } from "../src/run-events.ts";
import { getMetrics } from "../src/metrics-summary.ts";
import { buildReport, renderHtml, renderText, DEFAULT_STALE_HOURS } from "../src/report.ts";
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { parseArgs } from "node:util";

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

async function main() {
  if (process.argv.length > 2) {
    const argv = process.argv.slice(2);
    // "mcp" was previously unreachable (mainArgs's flag parser throws "Unknown argument" for
    // anything that isn't a --flag it recognizes) -- safe, backward-compatible extension point,
    // no existing caller could have relied on this positional word meaning anything.
    if (argv[0] === "mcp") {
      await runStdioServer();
      return;
    }
    // Same backward-compatible extension point as "mcp" above -- "agent" was previously an
    // unrecognized flag that threw.
    if (argv[0] === "agent") {
      await mainAgent(argv.slice(1));
      return;
    }
    // Same backward-compatible extension point -- `minerva metrics` is the human-friendly form of
    // the getMetrics ABI method (identical result, pretty-printed).
    if (argv[0] === "metrics") {
      process.stdout.write(JSON.stringify({ result: getMetrics({}) }, null, 2) + "\n");
      process.exit(0);
    }
    // `minerva report` -- the whole instance's state in one read-only, offline command (PANT-1261).
    if (argv[0] === "report") {
      mainReport(argv.slice(1));
      return;
    }
    // `minerva hive-bridge start|resume|status` -- plugin-hive envelopes on the feed (PANT-1255).
    if (argv[0] === "hive-bridge") {
      await mainHiveBridge(argv.slice(1));
      return;
    }
    if (Object.hasOwn(PARK_METHODS, argv[0]!)) {
      await mainPark(argv[0] as ParkCommand, argv.slice(1));
      return;
    }
    await mainArgs(argv);
    return;
  }

  const raw = await readStdin();

  let req: unknown;
  try {
    req = JSON.parse(raw);
  } catch (e) {
    process.stdout.write(
      JSON.stringify({
        error: {
          code: "VALIDATION_FAILED",
          message: `Malformed JSON on stdin: ${e instanceof Error ? e.message : String(e)}`,
          retry_after_ms: null,
        },
      }),
    );
    process.exit(1);
  }

  const response = await dispatch(req);
  process.stdout.write(JSON.stringify(response));
  process.exit("error" in response ? 1 : 0);
}

function nextValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined) throw new Error(`Missing value for ${flag}`);
  return value;
}

const PARK_METHODS = {
  park: "parkRun",
  answer: "stageAnswer",
  edit: "stageEdit",
  submit: "submitStaged",
  resume: "resumeRun",
  pending: "listPending",
  questions: "getQuestions",
  retract: "retractQuestion",
} as const;

type ParkCommand = keyof typeof PARK_METHODS;

const stringOption = { type: "string" } as const;
const booleanOption = { type: "boolean" } as const;
const targetOptions = { run: stringOption, bundle: stringOption, force: booleanOption };
const questionOptions = { question: stringOption, channel: stringOption };
const answerOptions = { answer: { type: "string", multiple: true } as const, "answer-file": stringOption };
const PARK_OPTIONS = {
  park: { run: stringOption, out: stringOption, "no-push": booleanOption },
  answer: { run: stringOption, ...questionOptions, ...answerOptions, "answers-file": stringOption, actor: stringOption },
  edit: { run: stringOption, ...questionOptions, path: stringOption, file: stringOption },
  submit: targetOptions,
  resume: { ...targetOptions, ...questionOptions, ...answerOptions },
  pending: { all: booleanOption, json: booleanOption },
  questions: { run: stringOption, channel: stringOption, json: booleanOption },
  retract: { run: stringOption, question: stringOption, reason: stringOption, actor: stringOption },
};

const HIVE_BRIDGE_HELP = `Usage: minerva hive-bridge <start|resume|status> --ticket <id> [--cwd <dir>] [options]

  start    Run a plugin-hive skill headless and park its question envelope on the ticket
           (POST /api/feed/questions). Needs --prompt.
  resume   Apply the ticket's submitted answers to the envelope and re-invoke the skill's
           original prompt exactly once. Run it when the ticket comes back after an answer.
  status   Print the ticket's bridge binding.

  --ticket <id>          The run's ticket (id or identifier)
  --cwd <dir>            The skill's workspace (default: current directory)
  --prompt <text>        start: the skill-invocation prompt, e.g. "/hive:kickoff ..."
  --questions-dir <rel>  Envelope dir relative to --cwd (default .pHive/questions)
`;

async function mainHiveBridge(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const { values } = parseArgs({
    args: rest,
    options: { ticket: stringOption, cwd: stringOption, prompt: stringOption, "questions-dir": stringOption, help: { type: "boolean", short: "h" } },
  });
  if (values.help || !sub || !["start", "resume", "status"].includes(sub)) {
    process.stdout.write(HIVE_BRIDGE_HELP);
    process.exitCode = values.help ? 0 : 1;
    return;
  }
  const params = {
    cwd: resolvePath(values.cwd ?? process.cwd()),
    ticket_id: values.ticket,
    skill_prompt: values.prompt,
    questions_dir: values["questions-dir"],
  };
  if (sub === "status") {
    const { bridgeStatus } = await import("../src/hive-feed-bridge.ts");
    process.stdout.write(JSON.stringify({ result: bridgeStatus({ cwd: params.cwd, ticket_id: String(values.ticket ?? "") }) }, null, 2) + "\n");
    return;
  }
  const response = await dispatch({ method: sub === "start" ? "startHiveBridge" : "resumeHiveBridge", params });
  process.stdout.write(JSON.stringify(response, null, 2) + "\n");
  process.exitCode = "error" in response ? 1 : 0;
}

interface ListedQuestion {
  id: string;
  channel: Channel;
  text: string;
  set_id?: string;
  required?: boolean;
  draft?: { answer: string | string[]; actor: string; staged_at: string };
}

// One line per question for the text views of `pending` and `questions`: set, required flag and
// the latest staged draft, so a surface can see where the answer set stands before submitting.
function questionLine(question: ListedQuestion): string {
  const set = question.set_id ? ` set=${question.set_id}` : "";
  const required = question.required === false ? " optional" : " required";
  const draft = question.draft
    ? `\n      draft (${question.draft.actor}): ${JSON.stringify(question.draft.answer)}`
    : "";
  return `  ${question.id} [${question.channel}]${set}${required} ${question.text}${draft}\n`;
}

// `minerva answer` stages through stageAnswers when given a batch file or an --actor; the plain
// --question/--answer form keeps going to stageAnswer.
function answerRequest(values: Record<string, unknown>, channel: string, answer: unknown):
  { method: string; params: Record<string, unknown> } | null {
  const file = values["answers-file"];
  if (file === undefined && values.actor === undefined) return null;
  if (typeof file === "string") {
    if (values.question !== undefined || answer !== undefined) {
      throw new MinervaError("VALIDATION_FAILED", "Use either --answers-file or --question with --answer/--answer-file");
    }
    const parsed = readAnswersFile(file);
    const actor = values.actor ?? parsed.actor;
    return { method: "stageAnswers", params: { run_id: values.run, channel, answers: parsed.answers, ...(actor !== undefined ? { actor } : {}) } };
  }
  return {
    method: "stageAnswers",
    params: { run_id: values.run, channel, actor: values.actor, answers: [{ question_id: values.question, answer }] },
  };
}

async function mainPark(command: ParkCommand, args: string[]): Promise<void> {
  const options: NonNullable<Parameters<typeof parseArgs>[0]>["options"] = { ...PARK_OPTIONS[command], help: { type: "boolean", short: "h" } } as const;
  const { values } = parseArgs({ args, options });
  if (values.help) {
    process.stdout.write(ARG_HELP);
    return;
  }

  if (values.answer !== undefined && values["answer-file"] !== undefined) {
    throw new Error("Use either --answer or --answer-file");
  }
  const answerFile = values["answer-file"];
  const supplied = values.answer;
  const answer = typeof answerFile === "string"
    ? readFileSync(answerFile, "utf8").trim()
    : Array.isArray(supplied) && supplied.length === 1 ? supplied[0] : supplied;
  const channel = values.channel ?? "human";
  let staged: ReturnType<typeof answerRequest> = null;
  if (command === "answer") {
    try {
      staged = answerRequest(values, channel as string, answer);
    } catch (e) {
      if (!(e instanceof MinervaError)) throw e;
      process.stdout.write(JSON.stringify({ error: { code: e.code, message: e.message, retry_after_ms: null } }, null, 2) + "\n");
      process.exitCode = 1;
      return;
    }
  }
  const params = {
    run_id: values.run,
    bundle: values.bundle,
    force: values.force,
    question_id: values.question,
    channel,
    answer,
    answers: command === "resume" ? [{ question_id: values.question, answer }] : undefined,
    path: values.path,
    content: typeof values.file === "string" ? readFileSync(values.file, "utf8") : undefined,
    out: values.out,
    push: values["no-push"] === true ? false : undefined,
    all: values.all,
    ...(command === "retract" ? { reason: values.reason, ...(values.actor !== undefined ? { actor: values.actor } : {}) } : {}),
  };
  const response = await dispatch(staged ?? { method: PARK_METHODS[command], params });
  if (command === "questions" && !values.json && "result" in response) {
    const { questions } = response.result as { questions: ListedQuestion[] };
    if (!questions.length) process.stdout.write(`No pending ${channel} questions.\n`);
    for (const question of questions) process.stdout.write(questionLine(question));
    return;
  }
  if (command === "pending" && !values.json && "result" in response) {
    const { runs, skipped } = response.result as {
      runs: { run_id: string; status: string; bundle_path: string | null; questions: ListedQuestion[] }[];
      skipped: number;
    };
    if (!runs.length) process.stdout.write("No matching runs.\n");
    for (const run of runs) {
      const bundle = run.bundle_path ? `  ${run.bundle_path}` : "";
      process.stdout.write(`${run.run_id}  ${run.status}${bundle}\n`);
      for (const question of run.questions) process.stdout.write(questionLine(question));
    }
    if (skipped) process.stderr.write(`Skipped ${skipped} unreadable run record(s).\n`);
    return;
  }
  process.stdout.write(JSON.stringify(response, null, 2) + "\n");
  // submit/resume: say on stderr whether the run finished or parked on a new question set, so a
  // caller reading only the exit code and stderr can tell the two apart.
  if ((command === "submit" || command === "resume") && "result" in response) {
    const { run_id, status } = response.result as { run_id: string; status: string };
    const next = status === "waiting_on_human" ? " (parked on a new question set: run `minerva questions`)" : "";
    process.stderr.write(`Run ${run_id}: ${status}${next}\n`);
  }
  process.exitCode = "error" in response ? 1 : 0;
}

async function mainArgs(argv: string[]): Promise<void> {
  const params: Record<string, unknown> = {};

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "--run":
        params.run_id = nextValue(argv, i, flag);
        i++;
        break;
      case "--resume":
        params.run_id = nextValue(argv, i, flag);
        i++;
        break;
      case "--question":
        params.question_id = nextValue(argv, i, flag);
        i++;
        break;
      case "--channel":
        params.channel = nextValue(argv, i, flag);
        i++;
        break;
      case "--answer":
        params.answer = nextValue(argv, i, flag);
        i++;
        break;
      case "--answer-file":
        params.answer = readFileSync(nextValue(argv, i, flag), "utf8").trim();
        i++;
        break;
      case "--parent":
        params.parent_issue_id = nextValue(argv, i, flag);
        i++;
        break;
      case "--project":
        params.project = nextValue(argv, i, flag);
        i++;
        break;
      case "--target-repo":
        params.target_repo = nextValue(argv, i, flag);
        i++;
        break;
      case "--file-to-multica":
        params.file_to_multica = true;
        break;
      case "--park":
        params.park = true;
        break;
      case "-h":
      case "--help":
        process.stdout.write(ARG_HELP);
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }

  if (!params.channel) params.channel = "human";

  const result = await resumeRun(params);

  process.stdout.write(JSON.stringify({ result }, null, 2) + "\n");
  process.exit(0);
}

// `minerva agent init` / `minerva agent status` -- detect installed agent CLIs (Claude Code,
// Codex CLI), register the MCP server for each, install the usage skill(s). Idempotent, safe to
// re-run any time (e.g. after installing a new harness). `--harness <name>` narrows either
// subcommand to just that one harness.
async function mainAgent(argv: string[]): Promise<void> {
  const sub = argv[0];
  if (sub !== "init" && sub !== "status") {
    process.stdout.write(AGENT_HELP);
    process.exit(sub === "-h" || sub === "--help" ? 0 : 1);
  }

  let harness: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--harness") {
      harness = nextValue(argv, i, "--harness");
      i++;
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }

  // Harness setup is install-time only (PANT-2084): agent-setup.ts registers the MCP server and
  // copies skills into a harness's config, which no planning run may do. It is loaded here, on the
  // `minerva agent` install command, and nowhere else -- never a static import, so no run path
  // (stdin ABI, `minerva mcp`, minerva-plan) even loads the module. src/agent-setup-reach.test.ts
  // guards this.
  const { agentInit, agentStatus } = await import("../src/agent-setup.ts");
  const result =
    sub === "init" ? agentInit(harness ? [harness] : undefined) : agentStatus(harness ? [harness] : undefined);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exit(0);
}

// Read-only: never writes under MINERVA_HOME. --html prints the single-file report to stdout so
// the caller decides where (and whether) it lands on disk.
function mainReport(args: string[]): void {
  const { values } = parseArgs({
    args,
    options: {
      output: { type: "string" },
      json: { type: "boolean" },
      html: { type: "boolean" },
      "stale-hours": { type: "string" },
      "skip-bytes": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(REPORT_HELP);
    process.exit(0);
  }
  const format = values.json ? "json" : values.html ? "html" : (values.output ?? "text");
  if (format !== "json" && format !== "text" && format !== "html") {
    throw new Error(`--output must be text, json or html (got "${format}")`);
  }
  let staleHours = DEFAULT_STALE_HOURS;
  if (values["stale-hours"] !== undefined) {
    staleHours = Number(values["stale-hours"]);
    if (!Number.isFinite(staleHours) || staleHours <= 0) {
      throw new Error(`--stale-hours must be a positive number (got "${values["stale-hours"]}")`);
    }
  }
  const report = buildReport({ staleHours, skipBytes: values["skip-bytes"] === true });
  const body =
    format === "json" ? JSON.stringify(report, null, 2) + "\n" : format === "html" ? renderHtml(report) : renderText(report);
  process.stdout.write(body);
  process.exit(0);
}

const REPORT_HELP = `minerva report — this instance's state in one command (read-only, offline)

  minerva report [--output text|json|html] [--json] [--html] [--stale-hours N] [--skip-bytes]

  --output json   the same facts as the default text view, as one JSON object
  --output html   a single self-contained HTML file on stdout (redirect it: > report.html)
  --stale-hours   an in_progress run idle longer than this is reported as stuck (default ${DEFAULT_STALE_HOURS})
  --skip-bytes    do not walk workspaces to total their size
`;

const AGENT_HELP = `minerva agent — one-command onboarding for agent/harness CLIs

  minerva agent init [--harness claude|codex]     detect harnesses, register the MCP server, install usage skills
  minerva agent status [--harness claude|codex]   report current state without changing anything
`;

// Resume a parked run by answering its pending question, then optionally file the resulting
// stories to Multica. Built entirely on the core provider-neutral ABI (submitAnswers/
// getRunStatus/getOutput) plus plan-runner.ts's own Multica-filing helper -- no dependency on any
// external decision-routing service, so --file-to-multica keeps working standalone.
async function resumeRun(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const runId = params.run_id;
  const questionId = params.question_id;
  const channel = params.channel;
  const answer = params.answer;
  if (typeof runId !== "string" || typeof questionId !== "string" || typeof answer !== "string") {
    throw new Error("--resume/--run, --question, and --answer/--answer-file are all required");
  }
  if (channel !== "agent" && channel !== "human") {
    throw new Error('--channel must be "agent" or "human"');
  }

  const fileToMultica = params.file_to_multica === true;
  const parentIssueId = typeof params.parent_issue_id === "string" ? params.parent_issue_id : undefined;
  if (fileToMultica && !parentIssueId) {
    throw new Error("--file-to-multica requires --parent <issue_id>");
  }

  try {
    await submitAnswers({
      run_id: runId,
      channel: channel as Channel,
      answers: [{ question_id: questionId, answer }],
    });
  } finally {
    // This process exits right after; let a terminal run event POST finish (src/run-events.ts).
    await settleRunEvents();
  }

  const after = getRunStatus({ run_id: runId }) as { status: string };
  const result: Record<string, unknown> = {
    run_id: runId,
    status: after.status,
    resumed: true,
    filed_stories: [],
    file_errors: [],
  };

  if (after.status === "complete" && fileToMultica) {
    const output = getOutput({ run_id: runId }) as { epic: CompletedEpic | null; epics?: CompletedEpic[] };
    const epics = output.epics ?? (output.epic ? [output.epic] : []);
    const filed = await fileAllStoriesToMultica(parentIssueId!, epics, {
      project: typeof params.project === "string" ? params.project : undefined,
      park: params.park === true,
      targetRepo: typeof params.target_repo === "string" ? params.target_repo : undefined,
    });
    result.filed_stories = filed.filed;
    result.file_errors = filed.errors;
  }

  return result;
}

const ARG_HELP = `minerva — JSON-over-stdio

  minerva --resume <run_id> --question <question_id> --answer "<answer>" [--channel human|agent]
          [--file-to-multica --parent <issue_id> [--park]] [--project <project_id>] [--target-repo owner/repo]
  minerva park --run UUID [--out DIR] [--no-push]
  minerva answer --run UUID --question ID --answer TEXT [--channel human|agent] [--actor NAME]
  minerva answer --run UUID --answers-file FILE [--channel human|agent] [--actor NAME]
          FILE: {"answers":[{"question_id":"q-1","answer":"..."|["..."]}],"actor":"..."}
  minerva questions --run UUID [--channel human|agent] [--json]   the open set with set, required and drafts
  minerva retract --run UUID --question ID --reason TEXT [--actor NAME]   withdraw a pending "question" that asks nothing
  minerva edit --run UUID --question ID --path RELATIVE_PATH --file FILE [--channel human|agent]
  minerva submit (--run UUID | --bundle DIR) [--force]
  minerva resume (--run UUID | --bundle DIR) --question ID --answer TEXT [--channel human|agent] [--force]
  minerva pending [--all] [--json]
  minerva report [--output text|json|html] [--stale-hours N]   instance state: runs, parked, stuck, disk (read-only)
  minerva metrics             cross-run planning KPIs (getMetrics) by driver and route lane
  minerva mcp                 run as an MCP server (stdio transport) exposing the full ABI as tools
  minerva agent init          detect installed agent CLIs, register the MCP server, install usage skills
  minerva agent status        report what's currently registered/installed, without changing anything
`;

main();
