"""Tests for scripts/docs_sync.py. Run: python3 -m unittest discover -s scripts -p 'test_*.py'"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import docs_sync  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parent.parent
BLOB = f"{docs_sync.REPO_URL}/blob/{docs_sync.SOURCE_REF}"
TREE = f"{docs_sync.REPO_URL}/tree/{docs_sync.SOURCE_REF}"


class RewriteLinksTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "docs/decisions").mkdir(parents=True)
        (self.root / "src").mkdir()
        (self.root / "docs/prd.md").write_text("# PRD\n")
        (self.root / "docs/abi.md").write_text("# ABI\n")
        (self.root / "src/driver.ts").write_text("")
        self.mapping = {
            "docs/prd.md": "process/artifacts/prd.md",
            "docs/decisions/review.md": "process/artifacts/decisions/review.md",
        }

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def rewrite(self, text: str, src: str = "docs/decisions/review.md") -> str:
        return docs_sync.rewrite_links(text, src, self.mapping[src], self.mapping, self.root)

    def test_link_to_staged_page_points_at_its_staged_copy(self) -> None:
        self.assertEqual(self.rewrite("see [the PRD](../prd.md#req-01)"), "see [the PRD](../prd.md#req-01)")
        self.assertEqual(
            self.rewrite("see [review](decisions/review.md)", src="docs/prd.md"),
            "see [review](decisions/review.md)",
        )

    def test_staged_link_is_recomputed_when_the_layout_changes(self) -> None:
        mapping = {"docs/prd.md": "a/prd.md", "docs/decisions/review.md": "b/c/d/review.md"}
        out = docs_sync.rewrite_links(
            "[p](../prd.md)", "docs/decisions/review.md", "b/c/d/review.md", mapping, self.root
        )
        self.assertEqual(out, "[p](../../../a/prd.md)")

    def test_link_to_unstaged_repo_file_becomes_a_github_url(self) -> None:
        self.assertEqual(self.rewrite("[abi](../abi.md#errors)"), f"[abi]({BLOB}/docs/abi.md#errors)")
        self.assertEqual(self.rewrite("[d](../../src/driver.ts)"), f"[d]({BLOB}/src/driver.ts)")
        self.assertEqual(self.rewrite("[s](../../src)"), f"[s]({TREE}/src)")

    def test_external_anchor_and_missing_targets_are_untouched(self) -> None:
        for text in (
            "[x](https://example.com/a.md)",
            "[x](#section)",
            "[x](mailto:a@example.com)",
            "[x](../nope.md)",
            "[x](../../../outside.md)",
        ):
            self.assertEqual(self.rewrite(text), text)

    def test_fenced_code_is_untouched(self) -> None:
        text = "```md\n[abi](../abi.md)\n```\n[abi](../abi.md)"
        self.assertEqual(self.rewrite(text), f"```md\n[abi](../abi.md)\n```\n[abi]({BLOB}/docs/abi.md)")

    def test_link_title_is_kept(self) -> None:
        self.assertEqual(self.rewrite('[abi](../abi.md "The ABI")'), f'[abi]({BLOB}/docs/abi.md "The ABI")')


class ProvenanceTest(unittest.TestCase):
    def test_note_goes_under_the_first_heading(self) -> None:
        out = docs_sync.add_provenance("# Title\n\nBody\n", "docs/prd.md").split("\n")
        self.assertEqual(out[0], "# Title")
        self.assertTrue(out[2].startswith("!!! quote"))
        self.assertIn(f"{BLOB}/docs/prd.md", out[3])
        self.assertEqual(out[-2], "Body")

    def test_note_leads_when_there_is_no_heading(self) -> None:
        self.assertTrue(docs_sync.add_provenance("Body\n", "docs/prd.md").startswith("!!! quote"))


class ScrubLocalPathsTest(unittest.TestCase):
    def test_home_directories_become_tilde(self) -> None:
        self.assertEqual(
            docs_sync.scrub_local_paths("at `/Users/someone/code/fork` and /home/ci/work/x."),
            "at `~/code/fork` and ~/work/x.",
        )

    def test_other_absolute_paths_are_kept(self) -> None:
        text = "see /usr/local/bin and ~/.minerva/runs"
        self.assertEqual(docs_sync.scrub_local_paths(text), text)


class ParseEpicTest(unittest.TestCase):
    def test_reads_title_and_counts_stories(self) -> None:
        text = (
            "name: x\ntitle: \"Lock the types\"\nplanning_team:\n  roster: [a]\n"
            "stories:\n  - id: one\n    title: nested title\n  - id: two\nnotes:\n  - id: not-a-story\n"
        )
        self.assertEqual(docs_sync.parse_epic(text), {"title": "Lock the types", "stories": 2})

    def test_tolerates_text_that_is_not_valid_yaml(self) -> None:
        text = "title: Fix a: b: c\nreason: this: is: not yaml\nstories:\n- id: one\n"
        self.assertEqual(docs_sync.parse_epic(text), {"title": "Fix a: b: c", "stories": 1})


class SyncRepoTest(unittest.TestCase):
    """Runs against a copy of this repo's real sources, so a deleted or renamed source fails here."""

    @classmethod
    def setUpClass(cls) -> None:
        import shutil

        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.tmp.name)
        for rel in ("docs", ".pHive/epics", ".pHive/brand", "assets"):
            shutil.copytree(REPO_ROOT / rel, cls.root / rel)
        (cls.root / "mkdocs_docs/process").mkdir(parents=True)
        (cls.root / "mkdocs_docs/process/index.md").write_text("# kept\n")
        cls.written = docs_sync.sync(cls.root)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.tmp.cleanup()

    def test_every_curated_page_and_static_file_is_staged(self) -> None:
        for _, dest in docs_sync.PAGES + docs_sync.STATIC:
            self.assertTrue((self.root / "mkdocs_docs" / dest).is_file(), dest)

    def test_hand_written_pages_survive_a_sync(self) -> None:
        self.assertEqual((self.root / "mkdocs_docs/process/index.md").read_text(), "# kept\n")

    def test_epic_index_lists_every_epic_and_links_only_to_staged_pages(self) -> None:
        import re

        index = (self.root / "mkdocs_docs/process/artifacts/epics.md").read_text()
        for epic in (REPO_ROOT / ".pHive/epics").glob("*/epic.yaml"):
            self.assertIn(f"`{epic.parent.name}`", index)
        links = re.findall(r"\]\((epics/[^)]+)\)", index)
        self.assertTrue(links)
        for link in links:
            self.assertTrue((self.root / "mkdocs_docs/process/artifacts" / link).is_file(), link)

    def test_no_local_machine_paths_are_published(self) -> None:
        for dest in self.written:
            if dest.endswith(".md"):
                text = (self.root / "mkdocs_docs" / dest).read_text(encoding="utf-8")
                self.assertNotRegex(text, r"/(Users|home)/\w", dest)

    def test_sync_is_repeatable(self) -> None:
        self.assertEqual(sorted(docs_sync.sync(self.root)), sorted(self.written))

    def test_missing_curated_source_fails_loudly(self) -> None:
        with tempfile.TemporaryDirectory() as empty:
            with self.assertRaises(FileNotFoundError):
                docs_sync.sync(Path(empty))


if __name__ == "__main__":
    unittest.main()
