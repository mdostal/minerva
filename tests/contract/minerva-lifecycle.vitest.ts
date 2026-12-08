// Minerva in the shared L1 interaction-lifecycle conformance suite (PANT-1250, p2-03).
//
// The suite is pantheon-v2's contracts/l1/interaction-lifecycle.contract.ts, consumed unmodified
// from the optional pantheon-v2 dependency pinned in package.json. This file only supplies the
// harness factory: each call is a new Minerva process on the suite's shared in-memory host, so the
// suite's restart and concurrent-writer checks run against MinervaLifecycle itself. No network,
// no board and no credential is involved.
//
// Run: npm run test:contract (part of npm run ci).
import { runInteractionLifecycleContract } from "pantheon-v2/contracts/l1/interaction-lifecycle.contract.ts";
import { MINERVA_INTERACTION_CAPABILITIES, MinervaLifecycle } from "../../src/interaction-lifecycle.ts";

runInteractionLifecycleContract("MinervaLifecycle", ({ host, process_id }) => new MinervaLifecycle(host, process_id), {
  capabilities: {
    ...MINERVA_INTERACTION_CAPABILITIES,
    park_kinds: [...MINERVA_INTERACTION_CAPABILITIES.park_kinds],
    resume_methods: [...MINERVA_INTERACTION_CAPABILITIES.resume_methods],
  },
});
