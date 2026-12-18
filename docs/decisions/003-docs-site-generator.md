# 003 — Docs site generator: stay on MkDocs Material, keep the content portable

**Status:** decided (PANT-2970, 2026-12-18) · **recheck_by: 2027-03-01**

---

## Question

PANT-2970 asked for an evaluation of MkDocs Material against Astro Starlight for this repo's
docs site, and for the right one to be implemented.

## Where the repo stood

- A MkDocs Material site already existed: ten reference pages in `mkdocs_docs/`, a brand
  stylesheet that mirrors `.pHive/brand/design-tokens.json`, and a deploy workflow.
- The public showcase surface is not the docs site. It is the hand-written landing page
  (`site/index.html`), published at the root of GitHub Pages. The docs live under `/docs/` and
  the landing page links to them.
- The site had never been published. `https://mdostal.github.io/minerva/docs/` returned 404 on
  2026-12-18 while the landing page linked to it in five places. The deploy workflow had no runs:
  it installed MkDocs without the mermaid plugin the config requires, and its path filter watched
  `docs/**` while the pages live in `mkdocs_docs/`.
- None of the planning and design documents were on the site.

## Decision

Stay on MkDocs Material for now. Fix the deploy. Publish the process and design documents
through a staging script that does not depend on any generator.

## Why

1. **The branded showcase already exists.** Starlight's main advantage here would be a custom,
   component-built front page. The landing page already does that job, on brand, and is covered
   by a token drift test. The docs site only has to be a clean, on-brand reference, and it is.
2. **A port buys nothing a reader would notice.** The reference pages use Material syntax in a
   few places (7 admonitions and 2 mermaid diagrams across ten pages on 2026-12-18), so a port is
   small but not free, and it would add an Astro dependency tree and a second lockfile to a repo
   whose runtime has two dependencies.
3. **HTML sidecars publish as they are.** MkDocs copies non-markdown files in the docs dir to the
   output unchanged, which is all the brand guide needs.

## The risk in staying, and how it is contained

MkDocs Material prints this notice on every build (9.8.3, 2026-12-18): it reaches end of life on
**2027-05-05**, with critical and security fixes until then, and its successor from the same
team, Zensical, reads an existing `mkdocs.yml`.

So this decision has a shelf life. To keep the eventual move cheap:

- The process and design pages are staged by `scripts/docs_sync.py`, a plain script that writes
  markdown files into the docs dir. It uses no MkDocs hook or plugin API, so the same staged tree
  feeds Zensical, Starlight or anything else that reads a folder of markdown.
- No new Material-only syntax was added to hand-written pages beyond one admonition on each
  staged page, which the script writes and can write differently.
- The one plugin in use is mermaid.

**Recheck by 2027-03-01:** try the Zensical build against this `mkdocs.yml`. If it builds the
site unchanged, switch `requirements.txt` and the build script. If it does not, that is the
point to weigh Starlight again, with the port cost above as the baseline.

## Not evaluated

Starlight was not built for this repo. Its fit was judged from what this repo needs, not from a
trial port. Zensical was not installed or tried either; the compatibility claim is the MkDocs
Material notice's, not a result measured here.

## A brief note on "dragon palette"

The ticket asks for the dragon palette where a site is a public showcase. This repo has its own
brand system (Midnight, Laurel, Ivory, Ink) in `.pHive/brand/`, already applied to the landing
page, the report and the docs. Nothing in this repo defines a dragon palette. The docs keep
Minerva's own brand. If a shared palette across all the repos' docs is wanted, that is a brand
decision for the operator, and the change is confined to `mkdocs_docs/stylesheets/brand.css`.
