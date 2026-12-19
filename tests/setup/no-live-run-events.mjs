// Test-run guard: never push a terminal-run event to a live core-api (PANT-2086).
//
// src/run-events.ts POSTs one event per terminal run to core-api's /api/gods/minerva/run-events
// whenever a core-api URL is configured. Inside the Pantheon runtime container PANTHEON_API_URL
// points at the live core-api, so every test run that completes or aborts a run would land a fake
// run in Argus. Tests that cover run events set MINERVA_RUN_EVENTS=on themselves and stub the HTTP
// call (__setRunEventFetchForTest).
//
// Loaded by `npm test` via `--import`, and appended to NODE_OPTIONS so every node subprocess a
// test spawns loads it too.

process.env.MINERVA_RUN_EVENTS = "off";

const importFlag = `--import=${new URL(import.meta.url).href}`;
if (!(process.env.NODE_OPTIONS ?? "").includes(importFlag)) {
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} ${importFlag}`.trim();
}
