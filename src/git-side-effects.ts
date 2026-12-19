// The one switch for Minerva's git network side effects (PANT-2084).
//
// Minerva's narrow job is planning. Cloning a target repo, fetching its base branch, committing the
// finished plan and pushing it belong to whoever runs Minerva: under Pantheon that is the runtime
// agent, which checks the repo out first (`multica repo checkout`) and commits and pushes the plan
// on its ticket branch afterwards.
//
//   MINERVA_GIT_SIDE_EFFECTS=off  Minerva never clones, fetches, commits or pushes. It plans in a
//                                 worktree of the local checkout it is given and reports the files
//                                 it wrote and the branch they sit on (`plan_artifacts`).
//   MINERVA_GIT_SIDE_EFFECTS=on   Minerva clones a slug/URL target on demand, commits the plan and
//                                 pushes it (the standalone behavior).
//   unset                         off when a Pantheon core-api URL is configured (Pantheon mode,
//                                 see pantheon-core-api.ts), otherwise on.
//
// Every git network call in a run path asks this module; nothing else decides.

import { resolvePantheonCoreApiUrl } from "./pantheon-core-api.ts";

export const GIT_SIDE_EFFECTS_VAR = "MINERVA_GIT_SIDE_EFFECTS";

export type GitSideEffects = "on" | "off";

export function gitSideEffects(env: NodeJS.ProcessEnv = process.env): GitSideEffects {
  const raw = env[GIT_SIDE_EFFECTS_VAR]?.trim().toLowerCase();
  if (raw) {
    if (raw === "on" || raw === "off") return raw;
    // A typo must not silently turn pushing on (or off), so it fails instead of falling back.
    throw new Error(`${GIT_SIDE_EFFECTS_VAR} must be "on" or "off", got "${env[GIT_SIDE_EFFECTS_VAR]}"`);
  }
  return resolvePantheonCoreApiUrl(env) ? "off" : "on";
}

export function gitSideEffectsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return gitSideEffects(env) === "on";
}

// Why they are off, for messages and reports.
export function gitSideEffectsOffReason(env: NodeJS.ProcessEnv = process.env): string {
  return env[GIT_SIDE_EFFECTS_VAR]?.trim()
    ? `${GIT_SIDE_EFFECTS_VAR}=off`
    : `Pantheon mode (a core-api URL is configured); set ${GIT_SIDE_EFFECTS_VAR}=on to opt in`;
}
