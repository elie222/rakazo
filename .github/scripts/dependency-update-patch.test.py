"""Exercise the publishing guard in disposable repositories, without network access."""

import os
import pathlib
import subprocess
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).with_name("apply-dependency-update.sh").resolve()


def git(root, *args):
    return subprocess.check_output(["git", *args], cwd=root, stderr=subprocess.DEVNULL)


class PatchHandoffTests(unittest.TestCase):
    def test_patch_scope_and_unchanged_checkout_on_rejection(self):
        cases = [
            ("package.json", "modify", True, '{"dependencies": {"left-pad": "1.3.0"}}\n'),
            ("src/new file.ts", "add", True, None),
            (".github/workflows/check.yml", "modify", False, None),
            ("AGENTS.md", "delete", False, None),
            ("nested/CLAUDE.md", "add", False, None),
            ("nested/SKILL.md", "add", False, None),
            (".env.production", "add", False, None),
            ("nested/.env.local", "add", False, None),
            (".agents", "symlink", False, None),
            (".codex/config.toml", "add", False, None),
            (".github/workflows/check.yml", "rename", False, None),
            # These run code at `pnpm install`, so a dependency bump must not reach them either.
            (".pnpmfile.cjs", "modify", False, None),
            ("pnpm-workspace.yaml", "modify", False, None),
            ("patches/some-lib.patch", "add", False, None),
            (".npmrc", "add", False, None),
            # A version bump may change package.json, but a script that runs at install may not.
            ("package.json", "modify", False, '{"scripts": {"postinstall": "node setup.js"}}\n'),
            # A JSON escape must not hide the key from the guard.
            ("package.json", "modify", False, '{"scripts": {"post\\u0069nstall": "node setup.js"}}\n'),
            ("package.json", "modify", False, '{"pnpm": {"onlyBuiltDependencies": ["sharp"]}}\n'),
            ("package.json", "modify", False, '{"packageManager": "pnpm@99.0.0"}\n'),
            # A manifest has to stay an object with the fields the workspace needs.
            ("package.json", "modify", False, "[]\n"),
            # A field that only looks like one stays allowed.
            ("package.json", "modify", True, '{"expo": {"install": {"exclude": ["sharp"]}}}\n'),
        ]
        for path, operation, allowed, content in cases:
            with self.subTest(path=path, operation=operation), tempfile.TemporaryDirectory() as directory:
                root = pathlib.Path(directory) / "repo"
                root.mkdir()
                git(root, "init", "-q")
                git(root, "config", "user.name", "Test")
                git(root, "config", "user.email", "test@example.invalid")
                git(root, "config", "commit.gpgsign", "false")
                git(root, "config", "core.hooksPath", "/dev/null")
                for initial in ("package.json", "AGENTS.md", ".github/workflows/check.yml"):
                    file = root / initial
                    file.parent.mkdir(parents=True, exist_ok=True)
                    file.write_text("before\n")
                git(root, "add", ".")
                git(root, "commit", "-qm", "fixture")
                file = root / path
                file.parent.mkdir(parents=True, exist_ok=True)
                if operation == "delete":
                    file.unlink()
                elif operation == "rename":
                    file.rename(root / "renamed.yml")
                elif operation == "symlink":
                    file.symlink_to("package.json")
                else:
                    file.write_text(content or "after\n")
                git(root, "add", "-N", ".")
                patch = git(root, "diff", "--binary", "HEAD")
                git(root, "reset", "--hard", "-q", "HEAD")
                git(root, "clean", "-fdq")
                temp = pathlib.Path(directory) / "temp"
                temp.mkdir()
                patch_file = temp / "update.patch"
                patch_file.write_bytes(patch)
                result = subprocess.run(
                    ["bash", str(SCRIPT), str(patch_file)],
                    cwd=root,
                    env={**os.environ, "RUNNER_TEMP": str(temp)},
                    capture_output=True,
                    check=False,
                )
                self.assertEqual(result.returncode == 0, allowed, result.stderr.decode())
                if allowed:
                    self.assertEqual(file.read_text(), content or "after\n")
                    self.assertEqual(git(root, "diff", "--cached", "--binary"), patch)
                else:
                    self.assertFalse(git(root, "status", "--porcelain"))


if __name__ == "__main__":
    unittest.main()
