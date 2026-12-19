// Test-run default: git side effects ON unless a test says otherwise (PANT-2084).
//
// src/git-side-effects.ts turns Minerva's clone/fetch/commit/push off when a Pantheon core-api URL
// is configured. Inside the Pantheon runtime container PANTHEON_API_URL is set, so without this the
// suite's push/clone tests (which run against local bare repos, never the network) would behave
// differently there than on a laptop. Tests of the off mode and of the default set or delete
// MINERVA_GIT_SIDE_EFFECTS themselves, or pass their own env to gitSideEffects().
//
// Loaded by `npm test` via `--import`, and appended to NODE_OPTIONS so node subprocesses a test
// spawns load it too.

process.env.MINERVA_GIT_SIDE_EFFECTS ??= "on";

const importFlag = `--import=${new URL(import.meta.url).href}`;
if (!(process.env.NODE_OPTIONS ?? "").includes(importFlag)) {
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} ${importFlag}`.trim();
}
