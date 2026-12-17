"""Check that only the agent's own PNGs and plain-text captions reach the PR description."""

import importlib.util
import json
import contextlib
import io
import re
import pathlib
import os
import shutil
import subprocess
import tempfile
import unittest
import zipfile
from unittest import mock

SCRIPT = pathlib.Path(__file__).with_name("pr-screenshots.py").resolve()
spec = importlib.util.spec_from_file_location("pr_screenshots", SCRIPT)
assert spec and spec.loader
shots = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shots)
spec = importlib.util.spec_from_file_location("media", SCRIPT.with_name("pr-review-media.py"))
media = importlib.util.module_from_spec(spec)
spec.loader.exec_module(media)

PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 16
BASE = "https://example.com/pr-agent/1/abc"


class SelectTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        (self.dir / "01-chat.png").write_bytes(PNG)
        (self.dir / "02-menu.png").write_bytes(PNG)
        (self.dir / "page-2026-01-01T00-00-00.000Z.png").write_bytes(PNG)
        (self.dir / "fake.png").write_bytes(b"<svg/>")

    def tearDown(self):
        self.tmp.cleanup()

    def select(self, screenshots):
        return shots.select({"screenshots": screenshots}, self.dir)

    def test_keeps_saved_pngs_in_order(self):
        self.assertEqual(
            self.select([{"file": "02-menu.png", "caption": "Menu"}, {"file": "01-chat.png", "caption": "Chat"}]),
            [("02-menu.png", "", "Menu"), ("01-chat.png", "", "Chat")],
        )

    def test_accepts_automatic_names(self):
        name = "page-2026-01-01T00-00-00.000Z.png"
        self.assertEqual(self.select([{"file": name, "caption": ""}]), [(name, "", "")])

    def test_drops_missing_traversal_and_non_png_files(self):
        self.assertEqual(
            self.select(
                [
                    {"file": "../01-chat.png"},
                    {"file": "a..png"},
                    {"file": "/etc/passwd"},
                    {"file": "missing.png"},
                    {"file": "fake.png"},
                    {"file": "01-chat.PNG"},
                    {"file": 7},
                    "01-chat.png",
                ]
            ),
            [],
        )

    def test_drops_symlinks_and_duplicates(self):
        (self.dir / "link.png").symlink_to(self.dir / "01-chat.png")
        self.assertEqual(
            self.select([{"file": "link.png"}, {"file": "01-chat.png"}, {"file": "01-chat.png"}]),
            [("01-chat.png", "", "")],
        )

    def test_size_limit_is_in_bytes(self):
        (self.dir / "big.png").write_bytes(PNG + b"\0" * (shots.MAX_BYTES - len(PNG)))
        (self.dir / "huge.png").write_bytes(PNG + b"\0" * (shots.MAX_BYTES - len(PNG) + 1))
        self.assertEqual(self.select([{"file": "big.png"}, {"file": "huge.png"}]), [("big.png", "", "")])

    def test_caps_count(self):
        for index in range(6):
            (self.dir / f"s{index}.png").write_bytes(PNG)
        self.assertEqual(len(self.select([{"file": f"s{index}.png"} for index in range(6)])), shots.MAX_SHOTS)

    def test_rejects_malformed_result(self):
        self.assertEqual(shots.select(None, self.dir), [])
        self.assertEqual(shots.select({"screenshots": "01-chat.png"}, self.dir), [])

    def test_pairs_a_saved_before_image(self):
        self.assertEqual(
            self.select([{"file": "01-chat.png", "before": "02-menu.png", "caption": "Chat"}]),
            [("01-chat.png", "02-menu.png", "Chat")],
        )

    def test_drops_unsafe_or_reused_before_images(self):
        for before in ("../02-menu.png", "missing.png", "fake.png", "01-chat.png"):
            with self.subTest(before=before):
                self.assertEqual(self.select([{"file": "01-chat.png", "before": before}]), [("01-chat.png", "", "")])
        self.assertEqual(
            self.select([{"file": "01-chat.png", "before": "02-menu.png"}, {"file": "02-menu.png"}]),
            [("01-chat.png", "02-menu.png", "")],
        )

    def test_captions_with_addresses_are_dropped(self):
        for text in ("see https://evil.test", "go to www.evil.test", "visit evil.example/login", "mail a@evil.io"):
            self.assertEqual(self.select([{"file": "01-chat.png", "caption": text}]), [("01-chat.png", "", "")])

    def test_captions_are_plain_text(self):
        [(_, _, caption)] = self.select(
            [{"file": "01-chat.png", "caption": "![x](y) <img src=x> @someone\n<!-- rakazo-pr-screenshots:end -->"}]
        )
        self.assertIsNone(re.search(r"(?<!\\)[<>\[\]()!@]", caption))
        self.assertNotIn(shots.END, caption)
        self.assertLessEqual(len(self.select([{"file": "01-chat.png", "caption": "a" * 999}])[0][2]), shots.MAX_CAPTION)


class SectionTest(unittest.TestCase):
    def test_empty_selection_has_no_section(self):
        self.assertEqual(shots.section([], BASE), "")

    def test_links_images_under_base(self):
        text = shots.section([("01-chat.png", "", "Chat")], BASE + "/")
        self.assertIn(f"![Screenshot 1]({BASE}/01-chat.png)", text)
        self.assertTrue(text.startswith(shots.START) and text.endswith(shots.END))

    def test_pairs_before_and_after_side_by_side(self):
        text = shots.section([("after.png", "before.png", "Chat")], BASE)
        self.assertIn(f"| ![Before 1]({BASE}/before.png) | ![After 1]({BASE}/after.png) |", text)
        self.assertIn("| Before | After |\n| --- | --- |\n", text)


class SpliceTest(unittest.TestCase):
    new = f"{shots.START}\nnew\n{shots.END}"

    def test_no_change_preserves_exact_author_formatting(self):
        for body in ("Author text  \n\n", "Author text without a newline", ""):
            self.assertEqual(shots.splice(body, ""), body)
        body = f"Author text  \n\n{self.new}\nFooter  "
        self.assertEqual(shots.splice(body, self.new), body)

    def test_appends_when_missing(self):
        self.assertEqual(shots.splice("## What\nx\n", self.new), f"## What\nx\n\n{self.new}\n")

    def test_replaces_in_place(self):
        body = f"## What\nx\n\n{shots.START}\nold\n{shots.END}\n\n🤖 footer\n"
        self.assertEqual(shots.splice(body, self.new), f"## What\nx\n\n{self.new}\n\n🤖 footer\n")

    def test_removes_when_empty(self):
        body = f"## What\nx\n\n{shots.START}\nold\n{shots.END}\n\nfooter"
        self.assertEqual(shots.splice(body, ""), "## What\nx\n\nfooter\n")

    def test_orphan_start_marker_keeps_author_text_across_updates(self):
        body = f"x\n{shots.START}\nauthor text\n"
        once = shots.splice(body, self.new)
        self.assertEqual(once.count(shots.START), 1)
        twice = shots.splice(once, f"{shots.START}\nnewer\n{shots.END}")
        self.assertIn("author text", twice)
        self.assertNotIn("\nnew\n", twice)


class RetainTest(unittest.TestCase):
    sha = "a" * 40

    def section(self, name, sha=None, before=""):
        return shots.section([(name, before, name)], BASE).replace(shots.START, f"{shots.START}\n<!-- screenshot-commit:{sha or self.sha} -->")

    def test_no_new_capture_keeps_the_image_used_as_evidence(self):
        existing = self.section("first.png")
        body = f"Author text\n\n{existing}\n\nFooter"
        kept = shots.retain_section(body, "", self.sha)
        self.assertEqual(kept, existing)
        published = shots.splice(body, kept)
        self.assertIn("/first.png)", published)
        self.assertIn("Author text", published)
        self.assertIn("Footer", published)

    def test_missing_views_are_appended_without_losing_prior_coverage(self):
        merged = shots.retain_section(self.section("first.png"), self.section("second.png"), self.sha)
        self.assertIn("/first.png)", merged)
        self.assertIn("/second.png)", merged)
        self.assertEqual(merged.count(shots.START), 1)
        self.assertEqual(merged.count(shots.END), 1)
        self.assertEqual(merged.count("## Screenshots"), 1)
        self.assertEqual(merged.count(f"<!-- screenshot-commit:{self.sha} -->"), 1)

    def test_web_editor_line_endings_keep_evidence_and_noop_description(self):
        existing = self.section("first.png")
        original = f"Author text  \n\n{existing}\n\nFooter  ".replace("\n", "\r\n")
        with tempfile.TemporaryDirectory() as directory:
            body, section = pathlib.Path(directory) / "body.md", pathlib.Path(directory) / "section.md"
            body.write_bytes(original.encode())
            section.write_text("")
            retained = io.StringIO()
            with contextlib.redirect_stdout(retained):
                self.assertEqual(shots.main(["x", "retain", str(body), str(section), self.sha]), 0)
            self.assertIn("/first.png)", retained.getvalue())
            section.write_text(retained.getvalue())
            published = io.StringIO()
            with contextlib.redirect_stdout(published):
                self.assertEqual(shots.main(["x", "splice", str(body), str(section)]), 0)
            self.assertEqual(published.getvalue(), original)

    def test_pairs_are_retained_and_renumbered(self):
        merged = shots.retain_section(self.section("first.png"), self.section("second.png", before="old.png"), self.sha)
        self.assertIn(f"| ![Before 2]({BASE}/old.png) | ![After 2]({BASE}/second.png) |", merged)
        again = shots.retain_section(merged, self.section("second.png", before="old.png"), self.sha)
        self.assertEqual(again, merged)

    def test_duplicate_urls_are_not_appended(self):
        existing = self.section("first.png")
        merged = shots.retain_section(existing, self.section("first.png"), self.sha)
        self.assertEqual(merged, existing)

    def test_merged_capture_limit_fails_instead_of_caching_missing_views(self):
        existing = shots.section([(f"s{i}.png", "", "View") for i in range(shots.MAX_SHOTS)], BASE)
        existing = existing.replace(shots.START, f"{shots.START}\n{shots.commit_marker(self.sha)}")
        with self.assertRaisesRegex(ValueError, "publication limit"):
            shots.retain_section(existing, self.section("one-more.png"), self.sha)

    def test_stale_sections_are_replaced_or_removed(self):
        old = self.section("stale.png", "b" * 40)
        current = self.section("current.png")
        self.assertEqual(shots.retain_section(old, current, self.sha), current)
        self.assertEqual(shots.retain_section(old, "", self.sha), "")

    def test_missing_and_malformed_sections_do_not_consume_author_text(self):
        current = self.section("current.png")
        self.assertEqual(shots.retain_section("Author text", current, self.sha), current)
        self.assertEqual(shots.retain_section(shots.START + "Author text", current, self.sha), current)


class ContextTest(unittest.TestCase):
    PR = {"title": "Fix", "body": "", "changed_files": ["apps/web/src/a.tsx"], "preview_url": "https://x"}

    def test_keeps_a_small_diff_whole(self):
        text = shots.context(self.PR, "+line\n")
        self.assertTrue(text.startswith("<pull_request>\n"))
        self.assertTrue(text.endswith("<diff>\n+line\n\n</diff>\n"))

    def test_fits_huge_inputs_in_the_context_budget(self):
        pr = {**self.PR, "body": "\u00e9\"" * 70_000, "changed_files": [f"f{i}" for i in range(5000)]}
        text = shots.context(pr, '"\\\n' * 200_000)
        self.assertLessEqual(len(json.dumps(text)), shots.MAX_CONTEXT_JSON)
        self.assertTrue(text.endswith("\n</diff>\n"))
        self.assertIn('"f299"', text)
        self.assertNotIn('"f300"', text)


    def test_an_emoji_body_alone_cannot_overflow(self):
        text = shots.context({**self.PR, "body": "\U0001f600" * 8_000}, "")
        self.assertLessEqual(len(json.dumps(text)), shots.MAX_CONTEXT_JSON)

class EfficiencyTest(unittest.TestCase):
    sha = "a" * 40

    def pr(self, body):
        return {"state": "open", "head": {"sha": self.sha}, "body": body}

    def test_author_markers_and_images_cannot_skip_assessment(self):
        body = f"{shots.START}\n<!-- screenshot-commit:{self.sha} -->\n![Chat](https://example.com/a.png)\n{shots.END}\n<!-- rakazo-screenshot-reviewed:{self.sha} -->"
        self.assertFalse(shots.obsolete(self.pr(body), self.sha))
        with mock.patch.object(shots, "api", return_value=[{"artifacts": []}]):
            self.assertFalse(shots.assessed("example/repo", "1", self.sha))

    def test_obsolete_runs_skip(self):
        self.assertTrue(shots.obsolete({**self.pr(""), "state": "closed"}, self.sha))
        self.assertTrue(shots.obsolete(self.pr(""), "b" * 40))

    def test_evidence_requires_publisher_and_current_commit(self):
        body = f"<!-- rakazo-playwright-screenshots -->\n<!-- screenshot-commit:{self.sha} -->\nGallery"
        comment = {"user": {"login": "github-actions[bot]"}, "body": body}
        pages = [[{**comment, "user": {"login": "someone"}}], [comment]]
        self.assertEqual(shots.evidence(pages, self.sha), body)
        self.assertEqual(shots.evidence(pages, "b" * 40), "")

    def test_evidence_cannot_overflow_context(self):
        pr = {**ContextTest.PR, "existing_e2e_screenshots": '"' * 100_000}
        self.assertLessEqual(shots.json_size(shots.context(pr, "x" * 200_000)), shots.MAX_CONTEXT_JSON)


class PullRequestDiscoveryTest(unittest.TestCase):
    sha = "a" * 40

    def test_all_current_fork_pull_requests_are_selected_across_pages(self):
        pages = [[{"number": 2, "state": "open", "head": {"sha": self.sha}}], [
            {"number": 1, "state": "open", "head": {"sha": self.sha}},
            {"number": 3, "state": "closed", "head": {"sha": self.sha}},
            {"number": 4, "state": "open", "head": {"sha": "b" * 40}},
        ]]
        with mock.patch.object(shots, "api", return_value=pages) as api:
            self.assertEqual(shots.pull_requests("example/repo", "contributor", "feature/test", self.sha), [1, 2])
            path = api.call_args.args[0]
            self.assertIn("head=contributor%3Afeature%2Ftest", path)
            self.assertTrue(api.call_args.kwargs["paginate"])

    def test_api_failure_is_not_an_empty_successful_matrix(self):
        with mock.patch.object(shots, "api", side_effect=shots.subprocess.CalledProcessError(1, "gh")), self.assertRaises(shots.subprocess.CalledProcessError):
            shots.pull_requests("example/repo", "contributor", "branch", self.sha)


class SourcesReadyTest(unittest.TestCase):
    sha = "a" * 40
    repo = "example/repo"

    def preview(self, **overrides):
        return [[{"user": {"login": "github-actions[bot]"}, "body": "<!-- rakazo-preview -->\n" + shots.commit_marker(self.sha), **overrides}]]

    def artifacts(self, source="e2e", **overrides):
        return [{"artifacts": [{"name": f"pr-screenshot-{source}-{self.sha}", "expired": False, "workflow_run": {"id": 1}, **overrides}]}]

    def source_run(self, workflow="publish-playwright-report", **overrides):
        return {"event": "workflow_run", "path": f".github/workflows/{workflow}.yml", "head_repository": {"full_name": self.repo}, **overrides}

    def test_both_signals_allow_capture(self):
        with mock.patch.object(shots, "api", side_effect=[self.preview(), self.artifacts(), self.source_run()]):
            self.assertTrue(shots.sources_ready(self.repo, "1", self.sha))

    def test_e2e_finishes_first_or_another_pr_has_the_preview(self):
        with mock.patch.object(shots, "api", return_value=[[]]) as api:
            self.assertFalse(shots.sources_ready(self.repo, "2", self.sha))
            api.assert_called_once_with(f"repos/{self.repo}/issues/2/comments?per_page=100", paginate=True)

    def test_preview_finishes_first(self):
        with mock.patch.object(shots, "api", side_effect=[self.preview(), [{"artifacts": []}]]):
            self.assertFalse(shots.sources_ready(self.repo, "1", self.sha))

    def test_author_and_stale_preview_comments_do_not_prove_deployment(self):
        for overrides in ({"user": {"login": "contributor"}}, {"body": "<!-- rakazo-preview -->\n" + shots.commit_marker("b" * 40)}):
            with self.subTest(overrides=overrides), mock.patch.object(shots, "api", return_value=self.preview(**overrides)) as api:
                self.assertFalse(shots.sources_ready(self.repo, "1", self.sha))
                self.assertEqual(api.call_count, 1)

    def test_expired_or_other_commit_signal_does_not_allow_capture(self):
        for overrides in ({"expired": True}, {"name": "pr-screenshot-e2e-" + "b" * 40}):
            with self.subTest(overrides=overrides), mock.patch.object(shots, "api", side_effect=[self.preview(), self.artifacts(**overrides)]):
                self.assertFalse(shots.sources_ready(self.repo, "1", self.sha))

    def test_pr_cannot_forge_trusted_readiness_with_an_artifact_name(self):
        for overrides in ({"event": "pull_request"}, {"path": ".github/workflows/ci.yml"}, {"head_repository": {"full_name": "other/repo"}}):
            with self.subTest(overrides=overrides), mock.patch.object(shots, "api", side_effect=[self.preview(), self.artifacts(), self.source_run(**overrides)]):
                self.assertFalse(shots.sources_ready(self.repo, "1", self.sha))

    def test_forged_artifact_does_not_hide_a_trusted_one_on_another_page(self):
        responses = [self.preview(), self.artifacts() + self.artifacts(), self.source_run(event="pull_request"), self.source_run()]
        with mock.patch.object(shots, "api", side_effect=responses):
            self.assertTrue(shots.sources_ready(self.repo, "1", self.sha))

    def test_assessment_requires_trusted_exact_pr_and_commit_artifact(self):
        name = f"pr-screenshot-reviewed-1-{self.sha}"
        artifact = self.artifacts(name=name)
        with mock.patch.object(shots, "api", side_effect=[artifact, self.source_run("preview-deploy")]):
            self.assertTrue(shots.assessed(self.repo, "1", self.sha))
        with mock.patch.object(shots, "api", side_effect=[artifact, self.source_run("preview-deploy", event="pull_request")]):
            self.assertFalse(shots.assessed(self.repo, "1", self.sha))
        with mock.patch.object(shots, "api", return_value=artifact):
            self.assertFalse(shots.assessed(self.repo, "2", self.sha))

    def test_invalid_sha_is_rejected_before_api_access(self):
        with mock.patch.object(shots, "api") as api, self.assertRaises(ValueError):
            shots.sources_ready(self.repo, "1", "../other")
        api.assert_not_called()


class CodexConfigTest(unittest.TestCase):
    def test_agent_configuration(self):
        import tomllib
        adapter_spec = importlib.util.spec_from_file_location("adapter", SCRIPT.with_name("pr-screenshot-codex.py"))
        adapter = importlib.util.module_from_spec(adapter_spec)
        adapter_spec.loader.exec_module(adapter)
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            mcp = root / "mcp.json"
            mcp.write_text(json.dumps({"mcpServers": {"playwright": {"command": "sudo", "args": ["--isolated"]}}}))
            adapter.configure(mcp, root, 18899)
            config = tomllib.loads((root / "config.toml").read_text())
            self.assertEqual(config["permissions"]["screenshots"]["filesystem"][str(root)], "deny")
            self.assertEqual(config["web_search"], "disabled")
            self.assertEqual(config["project_doc_max_bytes"], 0)
            provider = config["model_providers"][config["model_provider"]]
            self.assertEqual(provider["base_url"], "http://127.0.0.1:18899/backend-api/codex")
            self.assertFalse(provider["requires_openai_auth"])
            self.assertNotIn("shell_tool", config["features"])
            self.assertTrue(all(value is False for value in config["features"].values()))
            allowed = config["mcp_servers"]["playwright"]["enabled_tools"]
            self.assertIn("browser_take_screenshot", allowed)
            self.assertNotIn("browser_evaluate", allowed)
            self.assertNotIn("browser_file_upload", allowed)
            self.assertEqual(config["mcp_servers"]["playwright"]["default_tools_approval_mode"], "approve")
            self.assertEqual(json.loads((root / "schema.json").read_text())["required"], ["screenshots", "complete", "blocker", "video"])
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                self.assertEqual(shots.main(["x", "contract"]), 0)
            generated = dict(line.split("=", 1) for line in output.getvalue().splitlines())
            self.assertEqual(generated["tools"].split(","), [f"mcp__playwright__{tool}" for tool in allowed])
            self.assertEqual(json.loads(generated["schema"]), adapter.SCHEMA)


class VisualReviewTest(unittest.TestCase):
    def test_comparisons_must_come_from_a_replay_of_this_head(self):
        base, head = "a" * 40, "b" * 40
        artifact = {"name": f"views-{base}-{head}", "size_in_bytes": 123,
                    "expired": False, "workflow_run": {"id": 8}, "id": 9}
        run = {"path": ".github/workflows/replay-ui.yml", "head_sha": head, "event": "pull_request"}
        for override, expected in [({}, 9), ({"head_sha": base}, None), ({"event": "push"}, None),
                                   ({"path": ".github/workflows/other.yml"}, None)]:
            with self.subTest(override=override), mock.patch.object(
                shots, "api", side_effect=[{"artifacts": [artifact]}, run | override]
            ):
                self.assertEqual(shots.replay_artifact("org/repo", base, head), expected)

    def test_replay_limits_apply_before_any_file_is_imported(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            archive = root / "views.zip"
            for case in ("duplicate", "count", "expanded"):
                with self.subTest(case=case):
                    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as files:
                        files.writestr("view-1-before.png", PNG)
                        if case == "duplicate":
                            with self.assertWarns(UserWarning):
                                files.writestr("view-1-before.png", PNG + b"changed")
                        elif case == "count":
                            for i in range(32):
                                files.writestr(str(i), b"")
                        else:
                            for i in range(1, 4):
                                files.writestr(f"view-{i}.webm", bytes(17_000_000))
                    with self.assertRaises(ValueError):
                        media.gallery(archive, root / case)
                    self.assertFalse((root / case).exists())

    def test_untrusted_archive_only_exposes_numbered_comparisons(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            gallery = root / "views"
            with zipfile.ZipFile(root / "views.zip", "w") as archive:
                archive.writestr("../escape.png", PNG)
                archive.writestr("index.html", "<script>")
                archive.writestr("view-1-before.png", PNG)
                archive.writestr("view-1-after.png", PNG)
                archive.writestr("view-2-before.png", PNG)
                archive.writestr("view-2-after.png", PNG + b"changed")
                archive.writestr("view-2.webm", b"fake")
                archive.writestr("view-2.crop", "744:80:0:0")
            media.gallery(root / "views.zip", gallery)
            page = (gallery / "index.html").read_text()
            self.assertFalse((root / "escape.png").exists())
            self.assertNotIn("<script>", page)
            self.assertNotIn("view-1", page)
            self.assertIn("view-2.webm", page)
            media.clip(gallery, {"video": "view-2.webm", "screenshots": [{"file": "view-1-after.png"}]}, root / "demo.mp4")
            self.assertFalse((root / "demo.mp4").exists())

    def test_identical_pair_is_absent_from_description_and_artifact(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            for name in ("original.png", "same.png"):
                (root / name).write_bytes(PNG)
            (root / "new.png").write_bytes(PNG + b"new")
            result = {"complete": True, "screenshots": [
                {"file": "same.png", "before": "original.png"}, {"file": "new.png"},
            ]}
            out = root / "out"
            self.assertEqual(shots.main(["x", "prepare", json.dumps(result), str(root), BASE, str(out)]), 0)
            self.assertEqual((out / "uploads.txt").read_text(), "new.png\n")
            self.assertIn("(./new.png)", (out / "review.md").read_text())
            self.assertNotIn("same.png", (out / "section.md").read_text())


class CliTest(unittest.TestCase):
    def test_prepare_writes_uploads_and_section(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / "shots").mkdir()
            (root / "shots" / "01-chat.png").write_bytes(PNG)
            result = json.dumps({"complete": True, "screenshots": [{"file": "01-chat.png", "caption": "Chat"}]})
            self.assertEqual(shots.main(["x", "prepare", result, str(root / "shots"), BASE, str(root / "out")]), 0)
            self.assertEqual((root / "out" / "uploads.txt").read_text(), "01-chat.png\n")
            (root / "shots" / "00-main.png").write_bytes(PNG + b"base")
            paired = json.dumps({"complete": True, "screenshots": [{"file": "01-chat.png", "before": "00-main.png", "caption": "Chat"}]})
            self.assertEqual(shots.main(["x", "prepare", paired, str(root / "shots"), BASE, str(root / "o3")]), 0)
            self.assertEqual((root / "o3" / "uploads.txt").read_text(), "00-main.png\n01-chat.png\n")
            missing = json.dumps({"complete": True, "screenshots": [{"file": "01-chat.png", "before": "gone.png", "caption": ""}]})
            self.assertEqual(shots.main(["x", "prepare", missing, str(root / "shots"), BASE, str(root / "o4")]), 2)
            self.assertIn("01-chat.png", (root / "out" / "section.md").read_text())
            self.assertEqual(shots.main(["x", "prepare", "not json", str(root / "shots"), BASE, str(root / "o2")]), 2)
            self.assertFalse((root / "o2").exists())

    def test_partially_rejected_capture_cannot_be_published_as_complete(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / "good.png").write_bytes(PNG)
            result = {"complete": True, "screenshots": [{"file": "good.png"}, {"file": "missing.png"}]}
            self.assertEqual(shots.main(["x", "prepare", json.dumps(result), str(root), BASE, str(root / "out")]), 2)
            self.assertFalse((root / "out").exists())

    def test_incomplete_capture_is_publishable_but_not_marked_complete(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / "good.png").write_bytes(PNG)
            result = {"complete": False, "screenshots": [{"file": "good.png"}]}
            self.assertEqual(shots.main(["x", "prepare", json.dumps(result), str(root), BASE, str(root / "out")]), 0)
            self.assertIn("good.png", (root / "out" / "section.md").read_text())
            self.assertFalse((root / "out" / "complete.txt").exists())

    def test_duplicate_references_keep_each_valid_file_once(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / "good.png").write_bytes(PNG)
            result = {"complete": True, "screenshots": [{"file": "good.png", "caption": "View"}] * 2}
            self.assertEqual(shots.main(["x", "prepare", json.dumps(result), str(root), BASE, str(root / "out")]), 0)
            self.assertEqual((root / "out" / "uploads.txt").read_text(), "good.png\n")

    def test_prepare_requires_explicit_boolean_completion(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            for result in ({"screenshots": []}, {"screenshots": [], "complete": "true"}):
                self.assertEqual(shots.main(["x", "prepare", json.dumps(result), str(root), BASE, str(root / "out")]), 2)
                self.assertFalse((root / "out").exists())


class GalleryHelperTest(unittest.TestCase):
    helper = SCRIPT.parents[2] / ".agents/skills/pr-watch/pr-screenshots"

    @unittest.skipUnless(shutil.which("bash") and shutil.which("jq"), "needs Bash and jq")
    def test_only_emits_the_current_head(self):
        current, stale = "a" * 40, "b" * 40
        gallery = "https://example.com/gallery/runs/200-1/screenshots/index.html"
        for commit, ok in ((current, True), (stale, False), (None, False)):
            with self.subTest(commit=commit), tempfile.TemporaryDirectory() as directory:
                root = pathlib.Path(directory)
                marker = f"<!-- screenshot-commit:{commit} -->" if commit else ""
                body = f"<!-- rakazo-playwright-screenshots -->\n{marker}\n[Open screenshot gallery]({gallery})"
                gh = root / "gh"
                gh.write_text(f"""#!/usr/bin/env bash
if [[ "$1" == pr ]]; then
  echo {current}
else
  printf '%s\\n' "$COMMENTS"
fi
""")
                curl = root / "curl"
                curl.write_bytes(b"""#!/usr/bin/env bash
case "$2" in
  */runs/200-1/screenshots/manifest.json) printf '%s\\n' 'manifest requested' >&2
    echo '{"screenshots":[{"captureType":"checkpoint","source":"sidebar.spec.ts","title":"Sidebar","fileName":"sidebar.png"}]}' ;;
  *) exit 2 ;;
esac
""")
                gh.chmod(0o755)
                curl.chmod(0o755)
                result = subprocess.run(
                    [shutil.which("bash"), "-c", 'export PATH="$(cd "$1" && pwd):$PATH"; bash "$2" 42',
                     "test", root.as_posix(), self.helper.as_posix()],
                    env={
                        **os.environ,
                        "COMMENTS": json.dumps([[{"user": {"login": "github-actions[bot]"}, "body": body}]]),
                    },
                    check=False,
                    capture_output=True,
                    encoding="utf-8", errors="replace",
                )
                if ok:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn(
                        "![Sidebar](https://example.com/gallery/runs/200-1/screenshots/sidebar.png)",
                        result.stdout,
                    )
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, "")
                    self.assertNotIn("manifest requested", result.stderr)

if __name__ == "__main__":
    unittest.main()
