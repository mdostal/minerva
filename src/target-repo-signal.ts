// Target-repo signal (Gate-2, PAN-6745 follow-on) — the seam that carries a build target from a
// RAW seed all the way down to the decomposed child stories AND into the target GitHub repo.
//
// The build lane (auriga-build.instructions.md) resolves the repo a story is built in from, in
// order: (a) a `target_repo: <value>` line in the story DESCRIPTION, else (b) the ticket's
// `metadata.target_repo`, else (c) an Auriga default. `<value>` may be an owner/repo slug, a git
// URL, or a local path. This module is Minerva's side of that same signal:
//
//   - parseTargetRepoLine  — read the `target_repo:` line the build lane reads (from a seed's
//                            description / idea prose).
//   - normalizeTargetRepoValue — turn a slug | git URL | local path into { slug, repoName }.
//   - resolveLocalCheckout — map a slug/URL to a LOCAL git checkout under the plugin-repo base
//                            (cloning on demand), guaranteeing a `dev` branch, so Minerva can cut
//                            a worktree and commit+push the planned bundle into that real repo.
//
// Config-driven (project idiom): MINERVA_REPO_CHECKOUT_BASE overrides where slugs are checked out;
// it defaults to <MINERVA_HOME>/repos (MINERVA_HOME defaults to ~/.minerva), never a dev-laptop path.
// MINERVA_GIT_CLONE_PROTOCOL (https|ssh, default https) picks how a bare slug is cloned; https is the
// default because runner containers usually have no github.com host key (PANT-902).

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { resolveBaseBranch } from "./tool-descriptor.ts";
import { GIT_SIDE_EFFECTS_VAR, gitSideEffectsEnabled, gitSideEffectsOffReason } from "./git-side-effects.ts";

// Local base directory where target/plugin repos are checked out. A resolved owner/repo slug maps
// to <base>/<repo>. Config-driven so a different deployment can relocate it without a code change.
// Default: <MINERVA_HOME>/repos, the same MINERVA_HOME convention as run-manager.ts's minervaHome()
// (duplicated rather than imported, as telemetry.ts does, to keep this module free of run-manager).
export function repoCheckoutBase(): string {
  const override = process.env.MINERVA_REPO_CHECKOUT_BASE?.trim();
  if (override) return override;
  return join(process.env.MINERVA_HOME ?? join(homedir(), ".minerva"), "repos");
}

export type GitCloneProtocol = "https" | "ssh";

// Protocol used to clone a bare owner/repo slug. Explicit URLs are never rewritten. An unknown value
// throws rather than silently falling back, so a typo can't mask an operator's intent.
export function gitCloneProtocol(): GitCloneProtocol {
  const raw = process.env.MINERVA_GIT_CLONE_PROTOCOL?.trim().toLowerCase();
  if (!raw) return "https";
  if (raw === "https" || raw === "ssh") return raw;
  throw new Error(`MINERVA_GIT_CLONE_PROTOCOL must be "https" or "ssh", got "${process.env.MINERVA_GIT_CLONE_PROTOCOL}"`);
}

// Clone URL for a bare owner/repo slug under the configured protocol.
export function slugCloneUrl(slug: string, protocol: GitCloneProtocol = gitCloneProtocol()): string {
  return protocol === "ssh" ? `git@github.com:${slug}.git` : `https://github.com/${slug}.git`;
}

// Runs one git command; throws on a non-zero exit. Injectable so tests can stub git out entirely.
export type GitRunner = (args: string[], opts?: { env?: NodeJS.ProcessEnv }) => void;

const defaultGitRunner: GitRunner = (args, opts) => {
  execFileSync("git", args, { stdio: "pipe", ...(opts?.env ? { env: opts.env } : {}) });
};

// Extract the FIRST `target_repo: <value>` line from a text blob — byte-for-byte the same signal
// the build lane reads. Case-insensitive key, whitespace-tolerant, value is the first token after
// the colon. Returns the trimmed value, or null when no such line exists.
export function parseTargetRepoLine(text: string | undefined | null): string | null {
  if (!text) return null;
  const m = text.match(/^[ \t]*target_repo[ \t]*:[ \t]*(\S+)[ \t]*$/im);
  return m ? m[1]!.trim() : null;
}

// Classify + decompose a target_repo value into { slug, repoName }.
//   - owner/repo slug        -> slug="owner/repo", repoName="repo"
//   - GitHub URL (ssh/https) -> slug="owner/repo", repoName="repo"
//   - local filesystem path  -> slug=<derived from the checkout's origin remote, best-effort|null>,
//                               repoName=<last path segment>
export function normalizeTargetRepoValue(value: string): { slug: string | null; repoName: string } {
  const v = value.trim();

  // git@github.com:owner/repo(.git)  |  https://github.com/owner/repo(.git)
  const url = v.match(/github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (url) return { slug: `${url[1]}/${url[2]}`, repoName: url[2]! };

  // bare owner/repo slug (exactly one slash, no scheme, not a filesystem path)
  if (isSlug(v)) {
    const [owner, repo] = v.split("/");
    return { slug: `${owner}/${repo}`, repoName: repo! };
  }

  // local path -- derive a slug from its origin remote when the checkout already exists
  const localPath = expandHome(v);
  const repoName = localPath.replace(/\/+$/, "").split("/").pop() || localPath;
  let slug: string | null = null;
  try {
    const remote = execFileSync("git", ["-C", localPath, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const rm = remote.match(/github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
    if (rm) slug = `${rm[1]}/${rm[2]}`;
  } catch {
    // no checkout yet / no origin -- slug stays null (a path-only target still builds, just can't
    // be re-expressed as a slug for stamping onto child stories).
  }
  return { slug, repoName };
}

export interface ResolvedCheckout {
  // Absolute local git checkout path a worktree can be cut from (feeds allocateWorktreeWorkspace).
  localPath: string;
  // owner/repo slug to STAMP onto child stories + set as ticket metadata; null for a bare local
  // path whose origin remote could not be read.
  slug: string | null;
  // True iff this call cloned the repo (was previously absent locally).
  cloned: boolean;
}

// Map a target_repo value (slug | URL | local path) to a concrete LOCAL git checkout, cloning on
// demand and guaranteeing a `dev` branch exists so a run worktree can be cut from it.
//   - slug       -> <base>/<repoName>, cloned from slugCloneUrl(slug) (https unless
//                   MINERVA_GIT_CLONE_PROTOCOL=ssh) if absent.
//   - URL        -> <base>/<repoName>, cloned from the URL exactly as given if absent.
//   - local path -> used verbatim (legacy --target-repo behavior), still dev-branch-guaranteed.
// Throws only on a genuine clone failure (a target that literally cannot be checked out).
//
// With git side effects off (git-side-effects.ts; the default under Pantheon) this never touches
// the network or the checkout's branches: a local path is returned as given, and a slug or URL is
// refused, because cloning is the runtime's job (`multica repo checkout <url>`, then pass the path).
export function resolveLocalCheckout(value: string, runGit: GitRunner = defaultGitRunner): ResolvedCheckout {
  const v = value.trim();
  const { slug, repoName } = normalizeTargetRepoValue(v);
  const isUrl = /:\/\/|git@/i.test(v) || /github\.com[/:]/i.test(v);

  if (!gitSideEffectsEnabled()) {
    if (isUrl || isSlug(v)) {
      throw new Error(
        `target_repo "${v}" is a slug or URL, and Minerva does not clone: git side effects are off (${gitSideEffectsOffReason()}). ` +
          `Check the repo out first (under Pantheon: \`multica repo checkout <url>\`) and pass its local path as --target-repo. ` +
          `Standalone, ${GIT_SIDE_EFFECTS_VAR}=on lets Minerva clone it.`,
      );
    }
    return { localPath: expandHome(v), slug, cloned: false };
  }

  // A bare local path (absolute/home/relative or a multi-segment path that is not a slug): use it
  // as-is. This preserves the existing `--target-repo <abs path>` behavior exactly.
  if (!isUrl && !isSlug(v)) {
    const localPath = expandHome(v);
    ensureDevBranch(localPath, runGit);
    return { localPath, slug, cloned: false };
  }

  // Slug or URL -> a managed checkout under the repo base, cloned on demand.
  const localPath = join(repoCheckoutBase(), repoName);
  let cloned = false;
  if (!existsSync(localPath)) {
    const cloneUrl = isUrl ? v : slugCloneUrl(slug!);
    // SECURITY: `v` can originate from a Multica ticket's free-text description/title
    // (bin/minerva-plan.ts's --ticket flow, via parseTargetRepoLine), not just an operator-typed
    // CLI flag -- so it must be treated as untrusted. `isUrl`'s classification (`git@`/`://`/
    // `github.com` substring match) is a loose heuristic, not a safe allowlist: a crafted value
    // like `ext::sh%-c%touch$IFS/tmp/pwned%git@` matches it (via the trailing "git@") and gets
    // passed to `git clone` verbatim. Git's `ext::<command>` remote-helper transport then runs
    // that command directly -- a well-known git-clone-injection class, not theoretical. Rather
    // than hand-roll a URL-shape regex (error-prone, and the existing isUrl/isSlug heuristics
    // are proof this is easy to get subtly wrong), rely on git's own GIT_ALLOW_PROTOCOL
    // allowlist -- the mechanism git ships specifically for tools that clone caller-supplied
    // URLs. `file` stays allowed for this file's own local-clone tests (target-repo-signal.
    // test.ts uses file:// against a bare local repo, no network); `https`/`ssh` cover real
    // GitHub clones (including the git@host:owner/repo scp-like syntax, which git resolves via
    // the ssh transport). `ext`, `fd`, and everything else are excluded, closing this class
    // outright even if a future change reintroduces a looser isUrl heuristic upstream.
    try {
      runGit(["clone", cloneUrl, localPath], { env: { ...process.env, GIT_ALLOW_PROTOCOL: "file:https:ssh" } });
    } catch (err) {
      throw new Error(cloneFailureMessage(cloneUrl, isUrl, err), { cause: err });
    }
    cloned = true;
  }
  ensureDevBranch(localPath, runGit);
  return { localPath, slug, cloned };
}

// --- internals ------------------------------------------------------------------------------

function isSlug(v: string): boolean {
  return (
    !isAbsolute(v) &&
    !v.startsWith("~") &&
    !v.startsWith(".") &&
    !/:\/\/|git@/i.test(v) &&
    /^[\w.-]+\/[\w.-]+$/.test(v)
  );
}

function expandHome(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

function cloneFailureMessage(cloneUrl: string, isUrl: boolean, err: unknown): string {
  const stderr = (err as { stderr?: Buffer | string }).stderr?.toString().trim();
  const detail = stderr || (err instanceof Error ? err.message : String(err));
  const hint = isUrl
    ? "The URL is used exactly as given; pass an https:// URL, or make sure the runner has ssh access to the host."
    : `Slugs are cloned over ${gitCloneProtocol()}; set MINERVA_GIT_CLONE_PROTOCOL=https|ssh to change that, or pass an explicit URL.`;
  return `target_repo clone failed for ${cloneUrl}: ${detail}\n${hint}`;
}

function tryGit(runGit: GitRunner, cwd: string, args: string[]): boolean {
  try {
    runGit(["-C", cwd, ...args]);
    return true;
  } catch {
    return false;
  }
}

// Guarantee the checkout has a local base branch (`dev` unless MINERVA_BASE_BRANCH says otherwise;
// see tool-descriptor.ts resolveBaseBranch) for a worktree to be cut from. A freshly cloned repo
// only has its default branch checked out, so the base must be materialized. Best-effort refresh
// of the local base to origin's keeps run worktrees cut from the current base (Minerva is the only
// writer of these managed checkouts, and the base is never the checked-out branch of the
// bare/default clone, so a force-update of the ref is safe). Never throws -- a git hiccup here
// must not wedge planning.
function ensureDevBranch(localPath: string, runGit: GitRunner, base: string = resolveBaseBranch({})): void {
  tryGit(runGit, localPath, ["fetch", "origin", "--prune"]);
  const hasOriginDev = tryGit(runGit, localPath, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`]);
  const hasLocalDev = tryGit(runGit, localPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${base}`]);
  if (hasOriginDev) {
    if (hasLocalDev) tryGit(runGit, localPath, ["branch", "-f", base, `origin/${base}`]);
    else tryGit(runGit, localPath, ["branch", base, `origin/${base}`]);
    return;
  }
  if (!hasLocalDev) {
    // No base anywhere -> create it off the current default HEAD and publish it so the run branch
    // (and downstream build lane, which integrates into the base) has a real base to target.
    tryGit(runGit, localPath, ["branch", base]);
    tryGit(runGit, localPath, ["push", "-u", "origin", base]);
  }
}

// Append the build-lane-readable `target_repo: <slug>` signal to a story description, so the
// decomposed child story carries its build target the same way the seed did. No-op when the slug
// is unknown or the description already declares one (never double-stamps). The line is also valid
// YAML (a top-level key), so it is harmless whether the description is read as text or as YAML.
export function stampTargetRepo(description: string, slug: string | null | undefined): string {
  if (!slug) return description;
  if (/^[ \t]*target_repo[ \t]*:/im.test(description)) return description;
  const sep = description.length > 0 && !description.endsWith("\n") ? "\n" : "";
  return `${description}${sep}target_repo: ${slug}\n`;
}

// Derive the owner/repo slug from a git checkout / run-workspace's OWN origin remote — the
// authoritative, foolproof build target: the repo the plan actually ran against. This is the
// forward-facing mirror of the one-off backfill rule (a story's target_repo = the git origin of
// its Minerva workspace). Returns null when the path is not a git repo or has no origin remote (a
// genuinely greenfield / fresh_init workspace), so a child story legitimately carries no
// target_repo rather than a guessed one — Minerva never invents a repo it cannot prove.
export function deriveRepoSlugFromWorkspace(workspacePath: string | undefined | null): string | null {
  if (!workspacePath) return null;
  try {
    const remote = execFileSync("git", ["-C", workspacePath, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!remote) return null;
    return normalizeTargetRepoValue(remote).slug;
  } catch {
    return null;
  }
}
