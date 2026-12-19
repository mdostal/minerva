// Test-run guard: never let `minerva-plan --ticket` talk to a live core-api's plugin and feed
// routes (PANT-705).
//
// src/pantheon-adapter.ts looks up `GET /api/plugins/minerva` whenever a core-api URL is configured
// and, when it is enabled, raises parked questions on the ticket. Inside the Pantheon runtime
// container PANTHEON_API_URL points at the live core-api, so a test that runs minerva-plan with a
// ticket would post fake questions to a real ticket. Adapter tests pass their own env and a fake
// feed client instead.
//
// Loaded by `npm test` via `--import`, and appended to NODE_OPTIONS so every node subprocess a
// test spawns loads it too.

process.env.MINERVA_PANTHEON_ADAPTER = "off";

const importFlag = `--import=${new URL(import.meta.url).href}`;
if (!(process.env.NODE_OPTIONS ?? "").includes(importFlag)) {
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} ${importFlag}`.trim();
}
