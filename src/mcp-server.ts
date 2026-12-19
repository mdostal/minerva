// mcp-server.ts — MCP server exposing Minerva's core ABI (agent-interactivity epic).
//
// A thin adapter over dispatch.ts, Minerva's single existing entrypoint (see docs/architecture.md
// AD-1) -- every tool call here is exactly `dispatch({method, params})`, no new business logic,
// no duplicated validation. dispatch.ts's MinervaError -> {code, message} mapping is reused
// as-is; a tool call's result is {content:[{type:"text", text: JSON.stringify(...)}], isError?}
// per the MCP CallToolResult contract, so a calling agent gets the identical JSON shape it would
// get from the stdin-JSON ABI, just delivered as an MCP tool result instead of raw stdout.
//
// Descriptions below are written for the calling AGENT, not a human reader -- they carry the
// AD-5 "No Autonomous Progress" contract (never fabricate an answer; a run only advances on a
// real answer submitted explicitly) and the agent/human channel split, since an agent driving Minerva
// needs that context to use these tools correctly, not just their JSON shapes.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { dispatch } from "./dispatch.ts";

const SERVER_NAME = "minerva";
const SERVER_VERSION = "0.1.0";

const runProperties = { run_id: { type: "string", format: "uuid" } };
const bundleProperties = {
  ...runProperties,
  bundle: { type: "string", description: "Path to a parked bundle on this host." },
  force: { type: "boolean", description: "Take over an existing resume lease." },
};
const bundleTarget = [{ required: ["run_id"] }, { required: ["bundle"] }];
const questionProperties = {
  ...runProperties,
  question_id: { type: "string" },
  channel: { type: "string", enum: ["human", "agent"] },
};
const answerValue = {
  oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
};
// validate-run-id-uuid-shape story: mirrors dispatch.ts's RUN_ID_METHODS. mcp-server.ts is the
// other of the two ABI boundaries in front of run-manager.ts's runDir()/runRecordPath()
// path-join, so it rejects a non-UUID run_id here, before ever forwarding to dispatch().
const RUN_ID_TOOLS = new Set(["getRunStatus", "getQuestions", "submitAnswers", "resumeOnCause", "getOutput", "abortRun"]);

const TOOLS: Tool[] = [
  {
    name: "capabilities",
    description: "Report Minerva's ABI version. Call this first if you're unsure Minerva is reachable.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "startRun",
    description:
      "Start a new headless idea-to-spec run. Returns {run_id}. The run then drives itself " +
      "(kickoff+plan) and PARKS the moment it needs a decision -- it never guesses or fabricates " +
      "an answer (AD-5, No Autonomous Progress). This call returns once the run has parked or " +
      "finished, so there is nothing to wait for: read getRunStatus and getQuestions once. If a " +
      "'human' question is pending, do not loop on these reads. Hand the question to your host's " +
      "park and end your turn: under Pantheon the question goes to the board feed, the answer " +
      "raises a signal on the parked ticket, and you are woken to call submitAnswers.",
    inputSchema: {
      type: "object",
      properties: {
        idea: { type: "string", description: "The idea/requirement to plan, as free text. Required." },
        target_repo: { type: "string", description: "Optional owner/repo (or local path) to plan against. Omit for a fresh scratch workspace." },
        defaults: { type: "object", description: "Optional pre-baked-defaults override (see docs/plan-defaults.example.yaml). Omit to use the operator-configured default." },
        tool: {
          type: ["string", "object"],
          description:
            "Optional planning-tool descriptor: a built-in id (\"plugin-hive\") or " +
            "{id, invoke, state_path, completion_detector, question_source, base_branch?} (see docs/abi.md). " +
            "Omit to use plugin-hive.",
        },
      },
      required: ["idea"],
    },
  },
  {
    name: "getRunStatus",
    description:
      "Get a run's current status: 'in_progress' | 'waiting_on_human' | 'stalled' | 'complete' | 'aborted', " +
      "plus `park`: the open park as a pantheon:park-record/v1 (null when not parked). " +
      "A one-shot read: it never advances the run, and the status only changes when startRun or " +
      "a submit or resume call returns, so reading it again in a loop tells you nothing new.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "string" } },
      required: ["run_id"],
    },
  },
  {
    name: "listRuns",
    description: "List every run this Minerva instance knows about, with id/status/created_at.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "getQuestions",
    description:
      "Get a run's PENDING questions on one channel. A one-shot read: call it once after " +
      "startRun or a submit call returns, or once when you are woken. channel='agent' is for questions you (the " +
      "calling agent) can and should answer yourself, using your own judgment or context -- " +
      "routine, low-stakes gates. channel='human' is for genuine strategic decisions that need a " +
      "real human -- do NOT answer these yourself or guess on the human's behalf; surface them to " +
      "your own operator/user and wait for a real answer before calling submitAnswers on that " +
      "channel.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        channel: { type: "string", enum: ["agent", "human"] },
      },
      required: ["run_id", "channel"],
    },
  },
  {
    name: "submitAnswers",
    description:
      "Answer a run's pending question on a channel, advancing the run. Use only a real answer on " +
      "the 'human' channel; only submit an answer a real human actually gave. Answers one " +
      "question per call. If the resumed turn fails, the question stays pending and the run " +
      "stays waiting_on_human, so the call can be retried. Idempotent: re-submitting an answered " +
      "question returns outcome 'already_resumed' and drives nothing. Returns {outcome, run_id, " +
      "park_epoch, resumed_via?}; resumed_via 'state' means the session was gone and the run was " +
      "rebuilt from its workspace.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        channel: { type: "string", enum: ["agent", "human"] },
        answers: {
          type: "array",
          description:
            "Exactly one pending question being answered, as [{question_id, answer}]. More than " +
            "one entry is refused whole with VALIDATION_FAILED (nothing applied); submit one answer per call.",
          items: {
            type: "object",
            properties: {
              question_id: { type: "string" },
              answer: {
                description: "A string for single-select/free-text; an array of strings for multi-select.",
                oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
              },
            },
            required: ["question_id", "answer"],
          },
        },
      },
      required: ["run_id", "channel", "answers"],
    },
  },
  {
    name: "resumeOnCause",
    description:
      "Resume a run parked on time or a signal, with no answer. cause must fit the open park " +
      "(getRunStatus's park.reason): 'time' for awaiting-time, 'signal' with the park's " +
      "signal_key for awaiting-signal; anything else is outcome 'refused' and drives nothing. " +
      "park_epoch (getRunStatus's park.park_epoch) is required and is the idempotency key: a repeat " +
      "with the same epoch returns 'already_resumed' without a second turn.",
    inputSchema: {
      type: "object",
      properties: {
        ...runProperties,
        cause: { type: "string", enum: ["time", "signal"] },
        evidence: {
          type: "object",
          properties: {
            observed_at: { type: "string", description: "ISO timestamp the time passed or the signal arrived." },
            signal_key: { type: "string" },
            detail: { type: "object" },
          },
          required: ["observed_at"],
        },
        park_epoch: { type: "integer", minimum: 0 },
      },
      required: ["run_id", "cause", "evidence", "park_epoch"],
    },
  },
  {
    name: "parkRun",
    description: "Export a waiting run as a portable bundle and push its workspace branch by default.",
    inputSchema: {
      type: "object",
      properties: { ...runProperties, out: { type: "string" }, push: { type: "boolean" } },
      required: ["run_id"],
    },
  },
  {
    name: "stageAnswer",
    description: "Save an answer without advancing the run. Use an actual human answer for the human channel.",
    inputSchema: {
      type: "object",
      properties: { ...questionProperties, answer: answerValue },
      required: ["run_id", "question_id", "channel", "answer"],
    },
  },
  {
    name: "stageAnswers",
    description:
      "Record answers to a parked run's open questions without advancing it. Use this to save " +
      "partial answers and later edits, from any surface, any number of times: nothing is driven " +
      "until an explicit submit. Each call replaces a question's draft and keeps every earlier " +
      "value in its answer_log. question_id is Minerva's id (q-N) or the envelope qid. Use only a " +
      "real human answer on the 'human' channel. Returns staged question ids and missing_required: " +
      "required questions of the open set that still have no draft. The whole call is rejected, " +
      "with nothing written, if any entry fails (NOT_FOUND, WRONG_CHANNEL, VALIDATION_FAILED).",
    inputSchema: {
      type: "object",
      properties: {
        ...runProperties,
        channel: questionProperties.channel,
        answers: {
          type: "array",
          minItems: 1,
          description: "One or more {question_id, answer} entries, each for a different pending question.",
          items: {
            type: "object",
            properties: {
              question_id: { type: "string", description: "Minerva question id (q-N) or envelope qid." },
              answer: {
                description: "A string for free-text/single-select (one of options); a non-empty array of option strings for multi-select.",
                ...answerValue,
              },
            },
            required: ["question_id", "answer"],
          },
        },
        actor: { type: "string", description: "Who gave the answers (e.g. a user or surface name). Defaults to the channel." },
      },
      required: ["run_id", "channel", "answers"],
    },
  },
  {
    name: "stageEdit",
    description: "Write a file relative to plan-state for a pending question without advancing the run.",
    inputSchema: {
      type: "object",
      properties: { ...questionProperties, path: { type: "string" }, content: { type: "string" } },
      required: ["run_id", "question_id", "channel", "path", "content"],
    },
  },
  {
    name: "submitStaged",
    description: "Explicitly continue a run with all staged answers, including answers entered in questions.yaml.",
    inputSchema: { type: "object", properties: bundleProperties, oneOf: bundleTarget },
  },
  {
    name: "resumeRun",
    description: "Restore a parked workspace and continue with one supplied answer. Use an actual human answer for the human channel.",
    inputSchema: {
      type: "object",
      properties: {
        ...bundleProperties,
        channel: questionProperties.channel,
        answers: {
          type: "array",
          minItems: 1,
          maxItems: 1,
          items: {
            type: "object",
            properties: { question_id: { type: "string" }, answer: answerValue },
            required: ["question_id", "answer"],
          },
        },
      },
      required: ["channel", "answers"],
      oneOf: bundleTarget,
    },
  },
  {
    name: "listPending",
    description: "Read the local board feed of waiting runs, bundle paths and pending questions on both channels.",
    inputSchema: { type: "object", properties: { all: { type: "boolean", description: "Include runs in every status." } } },
  },
  {
    name: "getOutput",
    description:
      "Fetch a completed run's approved epic + stories. Fails with NOT_READY if the run hasn't " +
      "reached status 'complete' yet -- never returns a partial artifact.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "string" } },
      required: ["run_id"],
    },
  },
  {
    name: "abortRun",
    description: "Abort a run. Idempotent -- safe to call on an already-terminal run.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "string" } },
      required: ["run_id"],
    },
  },
  {
    name: "getMetrics",
    description:
      "Summarize planning KPIs across every local run: run count by status, completion rate " +
      "(complete / finished runs), and median/p90 turns, escalations, auto-resolutions and " +
      "time-to-spec -- overall, by driver, and by route lane. Read-only; reads local run records " +
      "only, never the network.",
    inputSchema: { type: "object", properties: {} },
  },
];

export function createServer(): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const params = (args ?? {}) as Record<string, unknown>;
    const response = await dispatch({ method: name, params });
    if ("error" in response) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify(response.error) }],
        isError: true,
      };
    }
    return { content: [{ type: "text" as const, text: JSON.stringify(response.result) }] };
  });

  return server;
}

export async function runStdioServer(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
