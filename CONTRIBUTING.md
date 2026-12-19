# Contributing to Minerva

Minerva is a small, focused tool — issues and PRs are welcome, but please read this first so your
contribution lands smoothly.

## Before you start

For anything beyond a trivial fix (typo, small doc correction), open an issue first describing
what you want to change and why. Minerva has a deliberately narrow scope (see the README's "Why
it's its own thing" section and `VISION.md`) — a PR that expands scope without prior discussion is
likely to be asked to narrow before it's reviewed.

## Contributing an integration

An integration for a new tool lives in its own repo, not in this one. See
[Integrations, section 4](mkdocs_docs/integrations.md#4-contributing-an-integration) for the path: a descriptor, a gate
test that drives it through `bin/minerva.ts`, and how a host selects it.

## Development setup

```bash
git clone https://github.com/mdostal/minerva.git
cd minerva
npm install
npm run ci   # test + typecheck + contract suite -- the authoritative local gate
```

No build step — `bin/minerva.ts` runs directly via `tsx`. `npm run build` is an alias for
`npm run typecheck` so the shared CI workflow (which runs `npm run build --if-present` before
`npm test`) enforces the typecheck too.

The suite is hermetic by default: `src/test-cli.ts` puts a stub `claude`
(`bin/stub-claude.ts`) first on PATH, so `npm test` never calls the real CLI, even when you're
logged in. `npm run test:hermetic` proves it with a tripwire `claude` that fails if invoked.
Opt into live integration with `MINERVA_TEST_REAL_CLAUDE=1`; the plugin-hive-fork tests also
need `MINERVA_HIVE_PLUGIN_DIR` pointing at a local checkout and skip without it.

### Building the docs site

The docs site (<https://mdostal.github.io/minerva/docs/>) is MkDocs Material, built from
`mkdocs_docs/`. Its Process & Design section is staged at build time from `docs/`, `.pHive/epics/`
and `.pHive/brand/` by `scripts/docs_sync.py`; the staged copies are gitignored, so edit the
sources. To add a planning doc to the site, add it to `PAGES` in that script and to `nav` in
`mkdocs.yml`.

```bash
python3 -m venv .venv-docs && .venv-docs/bin/pip install -r requirements.txt
PYTHON=.venv-docs/bin/python npm run docs:build   # stage + strict build into .docs-site/
PYTHON=.venv-docs/bin/python npm run docs:serve   # live preview
npm run docs:test                                 # unit tests for the staging script
```

`.github/workflows/docs.yml` runs the same build on every push to `main` and publishes it under
`/docs/` on the `gh-pages` branch. It never touches the landing page at the root of that branch.
See [decision 003](docs/decisions/003-docs-site-generator.md) for why the site stays on MkDocs.

`npm run test:contract` runs pantheon-v2's shared L1 interaction-lifecycle conformance suite
against `MinervaLifecycle` (`src/interaction-lifecycle.ts`) under vitest
(`tests/contract/*.vitest.ts`). The suite is consumed unmodified from `pantheon-v2`, an optional
git dependency pinned to a pantheon-v2 `dev` sha. pantheon-v2 is private, so a clone without
access installs without it and the script skips loudly. Set
`MINERVA_REQUIRE_LIFECYCLE_CONTRACT=1` to make a missing suite fail.

## Discipline this project follows

- **TDD, strictly.** Named → interfaced → full TDD → locked. New behavior gets a failing test
  first, then the implementation that makes it pass. See any recent commit for the pattern.
- **`npm run ci` is the gate**, not GitHub Actions. Run it locally before opening a PR; the CI
  workflow's job is a shared cross-repo convenience layer, not the source of truth (some tests
  need a real `claude` CLI/subprocess environment that CI's sandbox doesn't have).
- **No mocking of the Pantheon subprocess ABI.** Tests exercise real subprocesses, real temp git
  repos, and real file I/O wherever the code under test does the same — see `docs/architecture.md`
  AD-1. A test that mocks around the thing it's supposed to verify will be asked to change.
- **Fail loud, never guess.** Invalid config throws with an actionable message rather than
  silently defaulting. Keep that discipline in new code.

## Pull requests

- Keep PRs scoped to one change. Reference the issue it addresses.
- Include tests for new behavior and for bug fixes (a regression test that would have caught the
  bug).
- `npm run ci` must pass locally before you open the PR.

## Reporting bugs / security issues

Regular bugs: open a GitHub issue. Security vulnerabilities: see [SECURITY.md](./SECURITY.md) —
please don't file those as public issues.

## License

By contributing, you agree your contributions are licensed under this project's [MIT
License](./LICENSE).
