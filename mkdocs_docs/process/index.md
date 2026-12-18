# How Minerva was designed

Minerva is planned the same way it plans for others: an idea goes through discovery, a brief, a
PRD and an architecture, a human reviews the result, and only then is work cut into epics and
stories. Those planning documents are committed to the repo. This section publishes the ones that
tell the design story, as they were written.

The [reference pages](../index.md) describe what the code does today. The pages here describe why
it was built that way, and they are not rewritten when the code moves on.

## The planning chain

Each document resolves the open items left by the one before it.

| Step | Document | What it settles |
|------|----------|-----------------|
| 1 | [North star](artifacts/north-star.md) | The mission, before any discovery: idea in, approved spec out |
| 2 | [Discovery brief](artifacts/discovery-brief.md) | Who it is for, what v1 includes, what waits for v2, what is never in scope |
| 3 | [Product brief](artifacts/product-brief.md) | The problem and the target users, condensed from discovery |
| 4 | [PRD](artifacts/prd.md) | Testable requirements (REQ-01 onward) with acceptance criteria |
| 5 | [Architecture and decisions](artifacts/architecture-decisions.md) | Components, the API contract, the data model and decisions AD-1 to AD-5 |

## Review and proof before planning

The kickoff documents were reviewed by a person before any story was written, and the riskiest
assumption was tested with real runs first.

- [Kickoff review](artifacts/decisions/kickoff-review.md): the rulings that changed the
  architecture, and the requirement that a proof-of-concept spike gate planning.
- [Drivability spike](artifacts/spike-plugin-hive-drivability.md): the spike itself. It checks
  whether plugin-hive's kickoff can be driven headless, against real subprocesses.

## Decisions and scope since v1

- [002: the forked driver depends on an unmerged PR](artifacts/decisions/002-pr341-production-dependency.md):
  an open dependency and the operating stance accepted while it stays open.
- [003: docs site generator](artifacts/decisions/003-docs-site-generator.md): why this site stays
  on MkDocs Material for now, and what would change that.
- [Forked driver integration scope](artifacts/scope-forked-driver-integration.md): the seed
  document for wiring the forked driver to the real headless question protocol.

## Epics

The [epic index](artifacts/epics.md) lists every epic planned in this repo. Where an epic had a
written design discussion or a grill record, those are linked from the index. A grill is the step
where a second reviewer reads the draft design against the repo's own vocabulary and conventions
and lists every mismatch, hidden assumption and unresolved tension before any code is written.

Stories, episodes and cycle state are not published here. They are the working record of each
build, and they stay in [`.pHive/`](https://github.com/mdostal/minerva/tree/main/.pHive) in the
repo.

## Brand

The [brand system](brand-system.md) page covers the palette, type and status language shared by
this site, the landing page and the `minerva report --html` file.

## How this section stays current

Nothing on these pages is copied by hand. `scripts/docs_sync.py` stages them from `docs/` and
`.pHive/` at build time, and the site is rebuilt and redeployed on every push to `main`. To add a
document to this section, add it to the list at the top of that script and to the `nav` in
`mkdocs.yml`.
