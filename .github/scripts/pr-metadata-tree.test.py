"""Exercise the metadata checkout against disposable local Git refs."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("pr-metadata-tree.sh").resolve()


def git(root, *args):
    return subprocess.check_output(["git", *args], cwd=root, text=True).strip()


class MetadataTree(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = root = Path(folder.name)
        git(root, "init", "-q", "-b", "main")
        git(root, "config", "user.name", "Test")
        git(root, "config", "user.email", "test@example.invalid")
        git(root, "config", "commit.gpgsign", "false")
        git(root, "config", "core.hooksPath", "/dev/null")
        self.commit("base", "original")
        git(root, "switch", "-qc", "proposal")
        self.commit("change", "proposed")
        git(root, "switch", "-qc", "synthetic", "main")
        git(root, "merge", "-q", "--no-ff", "proposal", "-m", "merge")
        git(root, "update-ref", "refs/pull/1/merge", "HEAD")
        git(root, "switch", "-q", "main")

    def commit(self, path, text):
        (self.root / path).write_text(text)
        git(self.root, "add", path)
        git(self.root, "commit", "-qm", text)

    def validate(self, head="proposal"):
        root = self.root
        checkout = root / "checkout"
        git(root, "clone", "-q", "--depth=1", root.as_uri(), str(checkout))
        env = dict(os.environ, PR_HEAD=git(root, "rev-parse", head), PR_NUMBER="1",
                   GITHUB_OUTPUT=str(root / "output"), GITHUB_ENV=str(root / "env"))
        subprocess.run(["bash", SCRIPT, "main"], cwd=checkout, env=env, check=True)
        values = dict(line.split("=", 1) for line in (root / "env").read_text().splitlines())
        self.assertEqual(values["BASE_SHA"], git(root, "rev-parse", "main"))
        return values["PR_TREE"]

    def test_current_merge(self):
        self.assertEqual(self.validate(), git(self.root, "rev-parse", "synthetic^{tree}"))

    def test_stale_merge_includes_live_target(self):
        self.commit("base", "updated")
        tree = self.validate()
        checkout = self.root / "checkout"
        self.assertEqual(git(checkout, "show", tree + ":base"), "updated")
        self.assertEqual(git(checkout, "show", tree + ":change"), "proposed")
        self.assertFalse((checkout / "change").exists())

    def test_conflict_publishes_no_tree(self):
        self.commit("change", "conflicting")
        with self.assertRaises(subprocess.CalledProcessError):
            self.validate()
        self.assertFalse((self.root / "env").exists())

    def test_wrong_head(self):
        with self.assertRaises(subprocess.CalledProcessError):
            self.validate("main")
        self.assertFalse((self.root / "env").exists())


if __name__ == "__main__":
    unittest.main()
