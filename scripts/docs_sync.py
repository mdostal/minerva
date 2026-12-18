#!/usr/bin/env python3
"""Stage the curated Process / Design artifacts into the docs source tree.

The planning chain (docs/), the per-epic design discussions and grill records
(.pHive/epics/*/docs/) and the brand system (.pHive/brand/) are committed to the
repo but are not part of the MkDocs source dir. This script copies the curated
subset into mkdocs_docs/ so the site generator publishes it, and rewrites the
relative links inside each page so they still resolve.

Everything it writes is build output (gitignored). The sources stay the single
copy; re-run this before every build. Stdlib only, and no generator-specific
API, so the same staged tree works under MkDocs, Zensical or anything else that
reads a folder of markdown.

Usage: python3 scripts/docs_sync.py [--repo-root PATH]
"""
from __future__ import annotations

import argparse
import posixpath
import re
import shutil
import sys
from pathlib import Path

REPO_URL = "https://github.com/mdostal/minerva"
# The site is deployed from main, so links to files outside the site point there.
SOURCE_REF = "main"

DOCS_DIR = "mkdocs_docs"
ARTIFACTS = "process/artifacts"

# (source path in the repo, destination under mkdocs_docs/). Curated on purpose:
# the design story, not stories / episodes / cycle state.
PAGES: list[tuple[str, str]] = [
    ("docs/north-star.md", f"{ARTIFACTS}/north-star.md"),
    ("docs/initial-info.md", f"{ARTIFACTS}/discovery-brief.md"),
    ("docs/product-brief.md", f"{ARTIFACTS}/product-brief.md"),
    ("docs/prd.md", f"{ARTIFACTS}/prd.md"),
    ("docs/architecture.md", f"{ARTIFACTS}/architecture-decisions.md"),
    ("docs/decisions/kickoff-review.md", f"{ARTIFACTS}/decisions/kickoff-review.md"),
    (
        "docs/decisions/002-pr341-production-dependency.md",
        f"{ARTIFACTS}/decisions/002-pr341-production-dependency.md",
    ),
    (
        "docs/decisions/003-docs-site-generator.md",
        f"{ARTIFACTS}/decisions/003-docs-site-generator.md",
    ),
    (
        "docs/spike-plugin-hive-drivability-findings.md",
        f"{ARTIFACTS}/spike-plugin-hive-drivability.md",
    ),
    (
        "docs/scope/forked-driver-integration-next-phase.md",
        f"{ARTIFACTS}/scope-forked-driver-integration.md",
    ),
]

# Per-epic documents worth publishing, in the order they are written.
EPIC_DOCS: list[tuple[str, str]] = [
    ("design-discussion.md", "Design discussion"),
    ("grill-record.md", "Grill record"),
]

# Copied byte-for-byte (HTML sidecars and data files).
STATIC: list[tuple[str, str]] = [
    (".pHive/brand/brand-guide.html", "process/brand/brand-guide.html"),
    (".pHive/brand/design-tokens.json", "process/brand/design-tokens.json"),
    ("assets/icon.svg", "assets/icon.svg"),
    ("assets/favicon.ico", "assets/favicon.ico"),
]

# Directories this script owns and may delete before re-staging.
GENERATED_DIRS = [ARTIFACTS, "process/brand", "assets"]

_FENCE = re.compile(r"^\s*(```|~~~)")
_LINK = re.compile(r"(!?\[[^\]]*\])\(([^)\s]+)((?:\s+\"[^\"]*\")?)\)")
_EXTERNAL = re.compile(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|#|//)")


def rewrite_links(text: str, src: str, dest: str, mapping: dict[str, str], repo_root: Path) -> str:
    """Rewrite relative markdown links in a page moved from `src` to `dest`.

    A link to another staged page becomes a relative link to its staged copy.
    A link to any other file that exists in the repo becomes a GitHub URL.
    Anything else (external URLs, anchors, targets that do not exist) is kept.
    Fenced code blocks are left alone.
    """
    src_dir = posixpath.dirname(src)
    dest_dir = posixpath.dirname(dest)

    def replace(match: re.Match[str]) -> str:
        label, target, title = match.group(1), match.group(2), match.group(3)
        if _EXTERNAL.match(target):
            return match.group(0)
        path, _, anchor = target.partition("#")
        if not path:
            return match.group(0)
        resolved = posixpath.normpath(posixpath.join(src_dir, path))
        if resolved.startswith(".."):
            return match.group(0)
        suffix = f"#{anchor}" if anchor else ""
        if resolved in mapping:
            new = posixpath.relpath(mapping[resolved], dest_dir or ".")
            return f"{label}({new}{suffix}{title})"
        on_disk = repo_root / resolved
        if on_disk.exists():
            kind = "tree" if on_disk.is_dir() else "blob"
            return f"{label}({REPO_URL}/{kind}/{SOURCE_REF}/{resolved}{suffix}{title})"
        return match.group(0)

    out: list[str] = []
    fence: str | None = None
    for line in text.split("\n"):
        marker = _FENCE.match(line)
        if marker:
            if fence is None:
                fence = marker.group(1)
            elif marker.group(1) == fence:
                fence = None
            out.append(line)
        elif fence is not None:
            out.append(line)
        else:
            out.append(_LINK.sub(replace, line))
    return "\n".join(out)


_HOME = re.compile(r"/(?:Users|home)/[^/\s`\"')]+")


def scrub_local_paths(text: str) -> str:
    """Replace a contributor's home directory with `~`.

    Planning documents quote absolute paths from the machine they were written
    on. The path under the home directory is the useful part; the account name
    is not, and it should not be on a public site.
    """
    return _HOME.sub("~", text)


def add_provenance(text: str, src: str) -> str:
    """Insert a note under the first heading saying where the page comes from."""
    note = (
        f'!!! quote "Planning artifact"\n'
        f"    Published as written from [`{src}`]({REPO_URL}/blob/{SOURCE_REF}/{src}). "
        f"It records the thinking at the time and is not kept in step with the code; "
        f"the reference pages are the current behaviour.\n"
    )
    lines = text.split("\n")
    for i, line in enumerate(lines):
        if line.startswith("# "):
            return "\n".join(lines[: i + 1] + ["", note] + lines[i + 1 :])
    return note + "\n" + text


def parse_epic(text: str) -> dict[str, object]:
    """Pull the title and story count out of an epic.yaml.

    Line-based on purpose: several epic files are not strictly valid YAML
    (unquoted colons in free text), and only two top-level facts are needed.
    """
    title = ""
    stories = 0
    in_stories = False
    for line in text.split("\n"):
        if in_stories and re.match(r"^\s{0,4}-\s+id:", line):
            stories += 1
        elif re.match(r"^[A-Za-z_]", line):
            in_stories = line.startswith("stories:")
            m = re.match(r"^title:\s*(.+?)\s*$", line)
            if m and not title:
                title = m.group(1).strip("\"'")
    return {"title": title, "stories": stories}


def epic_pages(repo_root: Path) -> list[tuple[str, str]]:
    pages = []
    for epic_dir in sorted((repo_root / ".pHive/epics").glob("*/")):
        for name, _ in EPIC_DOCS:
            if (epic_dir / "docs" / name).is_file():
                pages.append(
                    (
                        f".pHive/epics/{epic_dir.name}/docs/{name}",
                        f"{ARTIFACTS}/epics/{epic_dir.name}/{name}",
                    )
                )
    return pages


def render_epic_index(repo_root: Path) -> str:
    rows = []
    for epic_file in sorted((repo_root / ".pHive/epics").glob("*/epic.yaml")):
        slug = epic_file.parent.name
        info = parse_epic(epic_file.read_text(encoding="utf-8"))
        links = [
            f"[{label}](epics/{slug}/{name})"
            for name, label in EPIC_DOCS
            if (epic_file.parent / "docs" / name).is_file()
        ]
        title = str(info["title"] or slug).replace("|", "\\|")
        rows.append(f"| `{slug}` | {title} | {info['stories']} | {' · '.join(links) or '—'} |")
    return (
        "# Epics\n\n"
        "Every epic planned in this repo, generated from `.pHive/epics/*/epic.yaml` at build "
        "time. Where an epic went through a written design discussion or a grill (the "
        "pressure-test of the plan before any code), those records are linked. Stories, "
        "episodes and cycle state are left out: they are the working churn, and they live in "
        f"[the repo]({REPO_URL}/tree/{SOURCE_REF}/.pHive/epics).\n\n"
        "| Epic | What it set out to do | Stories | Design records |\n"
        "|------|-----------------------|---------|----------------|\n" + "\n".join(rows) + "\n"
    )


def sync(repo_root: Path) -> list[str]:
    """Stage everything. Returns the destination paths written, relative to the docs dir."""
    docs = repo_root / DOCS_DIR
    for rel in GENERATED_DIRS:
        shutil.rmtree(docs / rel, ignore_errors=True)

    pages = PAGES + epic_pages(repo_root)
    mapping = dict(pages)
    written: list[str] = []

    for src, dest in pages:
        source = repo_root / src
        if not source.is_file():
            raise FileNotFoundError(f"docs_sync: curated source is missing: {src}")
        text = source.read_text(encoding="utf-8")
        text = scrub_local_paths(rewrite_links(text, src, dest, mapping, repo_root))
        text = add_provenance(text, src)
        out = docs / dest
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text, encoding="utf-8")
        written.append(dest)

    index = docs / ARTIFACTS / "epics.md"
    index.parent.mkdir(parents=True, exist_ok=True)
    index.write_text(render_epic_index(repo_root), encoding="utf-8")
    written.append(f"{ARTIFACTS}/epics.md")

    for src, dest in STATIC:
        source = repo_root / src
        if not source.is_file():
            raise FileNotFoundError(f"docs_sync: static source is missing: {src}")
        out = docs / dest
        out.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, out)
        written.append(dest)

    return written


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--repo-root", default=str(Path(__file__).resolve().parent.parent))
    args = parser.parse_args(argv)
    try:
        written = sync(Path(args.repo_root))
    except FileNotFoundError as err:
        print(err, file=sys.stderr)
        return 1
    print(f"docs_sync: staged {len(written)} files into {DOCS_DIR}/")
    return 0


if __name__ == "__main__":
    sys.exit(main())
