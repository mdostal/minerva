// agent-setup-reach.test.ts -- harness setup is install-time only (PANT-2084).
//
// src/agent-setup.ts registers Minerva's MCP server with a harness and copies skills into the
// harness's config directory. A planning run must never do that, so the module may be loaded from
// exactly one place: the `minerva agent init|status` install command, through a dynamic import
// inside bin/minerva.ts's mainAgent. This walks the real import graph of the source tree (static
// imports, re-exports and dynamic imports alike) and fails when any other file names the module,
// or when a run entrypoint can reach it through static imports.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AGENT_SETUP = "src/agent-setup.ts";
const INSTALL_CLI = "bin/minerva.ts";

// Everything a planning run starts from: the stdin ABI + `minerva mcp` (bin/minerva.ts ->
// dispatch.ts / mcp-server.ts), the headless planner (bin/minerva-plan.ts -> plan-runner.ts) and
// the engine they all drive.
const RUN_ENTRYPOINTS = [
  "bin/minerva.ts",
  "bin/minerva-plan.ts",
  "src/dispatch.ts",
  "src/mcp-server.ts",
  "src/kickoff-engine.ts",
  "src/plan-runner.ts",
];

function sourceFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const rel = join(dir, name);
    if (statSync(join(ROOT, rel)).isDirectory()) return sourceFiles(rel);
    return /\.(ts|mts|mjs|js)$/.test(name) && !/\.test\.ts$/.test(name) ? [rel] : [];
  });
}

interface Import {
  specifier: string;
  dynamic: boolean;
  index: number;
}

// `import ... from "x"`, `export ... from "x"`, `import "x"` and `import("x")`. Comments are
// blanked first so prose that mentions a module is not mistaken for an import.
function importsOf(source: string): Import[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length)).replace(/(^|[^:"'`])\/\/.*$/gm, (m, p: string) => p + " ".repeat(m.length - p.length));
  const found: Import[] = [];
  for (const m of code.matchAll(/\b(?:import|export)\b[^;'"`()]*?\bfrom\s*["']([^"']+)["']/g)) {
    found.push({ specifier: m[1]!, dynamic: false, index: m.index });
  }
  for (const m of code.matchAll(/\bimport\s*["']([^"']+)["']/g)) {
    found.push({ specifier: m[1]!, dynamic: false, index: m.index });
  }
  for (const m of code.matchAll(/\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) {
    found.push({ specifier: m[1]!, dynamic: true, index: m.index });
  }
  return found;
}

function resolveImport(fromRel: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null; // a package, not a source file
  const abs = resolve(ROOT, dirname(fromRel), specifier);
  return existsSync(abs) ? relative(ROOT, abs) : null;
}

const files = [...sourceFiles("src"), ...sourceFiles("bin")];
const graph = new Map(files.map((rel) => [rel, importsOf(readFileSync(join(ROOT, rel), "utf8"))]));

test("sanity: the import scan sees real imports, so an empty result means something", () => {
  assert.ok(existsSync(join(ROOT, AGENT_SETUP)), "agent-setup.ts exists");
  for (const entry of RUN_ENTRYPOINTS) assert.ok(graph.has(entry), `${entry} exists`);
  const dispatch = graph.get("src/dispatch.ts")!.map((i) => resolveImport("src/dispatch.ts", i.specifier));
  assert.ok(dispatch.includes("src/kickoff-engine.ts"), "dispatch.ts -> kickoff-engine.ts is found");
  assert.deepEqual(
    importsOf('// import { x } from "./agent-setup.ts";\nconst s = 1;\n'),
    [],
    "a commented-out import is not an import",
  );
  assert.equal(importsOf('const m = await import("./agent-setup.ts");')[0]?.dynamic, true);
});

test("agent-setup is named by exactly one file: the install CLI, as a dynamic import inside mainAgent", () => {
  const importers: Array<{ file: string; dynamic: boolean; index: number }> = [];
  for (const [file, imports] of graph) {
    if (file === AGENT_SETUP) continue;
    for (const i of imports) {
      if (resolveImport(file, i.specifier) === AGENT_SETUP) importers.push({ file, dynamic: i.dynamic, index: i.index });
    }
  }
  assert.deepEqual(
    importers.map(({ file, dynamic }) => ({ file, dynamic })),
    [{ file: INSTALL_CLI, dynamic: true }],
    "only bin/minerva.ts may load agent-setup.ts, and only dynamically",
  );

  // ...and that one import sits inside mainAgent, the `minerva agent init|status` handler.
  const source = readFileSync(join(ROOT, INSTALL_CLI), "utf8");
  const start = source.indexOf("async function mainAgent(");
  assert.ok(start >= 0, "mainAgent exists");
  const end = source.indexOf("\n}\n", start);
  const at = importers[0]!.index;
  assert.ok(at > start && at < end, "the dynamic import is inside mainAgent");
  const callers = [...source.matchAll(/\bmainAgent\s*\(/g)].length;
  assert.equal(callers, 2, "mainAgent is declared once and called once");
  assert.match(source, /if \(argv\[0\] === "agent"\) \{\s*await mainAgent\(argv\.slice\(1\)\);/, "it is called only for `minerva agent ...`");
});

test("no run entrypoint reaches agent-setup through static imports", () => {
  for (const entry of RUN_ENTRYPOINTS) {
    const seen = new Set<string>([entry]);
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.shift()!;
      for (const i of graph.get(file) ?? []) {
        if (i.dynamic) continue;
        const target = resolveImport(file, i.specifier);
        if (target && !seen.has(target)) {
          seen.add(target);
          queue.push(target);
        }
      }
    }
    assert.ok(!seen.has(AGENT_SETUP), `${entry} statically reaches ${AGENT_SETUP}`);
    assert.ok(seen.size > 1, `${entry}: the walk followed its imports`);
  }
});
