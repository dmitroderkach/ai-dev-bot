"""The gate's check of the fetched stack module (modules/stack/gate/module-on-main.sh, run by tf-plan and tf-apply before
anything of the module runs): only a commit on its repository's main passes, whatever tag the project pins; a local
module passes; anything unreadable fails closed. Local git repositories only (file:// origin, no network).

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import os
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(__file__), "..", "..", "gate", "module-on-main.sh")
MODULE_DIR = ".terraform/modules/stack/modules/stack"
GIT_ENV = {
    "GIT_AUTHOR_NAME": "t",
    "GIT_AUTHOR_EMAIL": "t@example.com",
    "GIT_COMMITTER_NAME": "t",
    "GIT_COMMITTER_EMAIL": "t@example.com",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_TERMINAL_PROMPT": "0",
}


@unittest.skipUnless(shutil.which("git") and shutil.which("bash"), "git and bash needed")
class ModuleOnMain(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.env = {**os.environ, **GIT_ENV, "HOME": self.tmp}
        # The template: v1.0.0-rc.1 on main, v1.0.0-rc.2 on a side branch (a moved or never merged pre-release)
        self.origin = os.path.join(self.tmp, "template")
        os.makedirs(os.path.join(self.origin, "modules", "stack"))
        self.git(self.origin, "init", "-q", "-b", "main")
        self.commit(self.origin, "one")
        self.git(self.origin, "tag", "v1.0.0-rc.1")
        self.git(self.origin, "checkout", "-q", "-b", "side")
        self.commit(self.origin, "unreviewed")
        self.git(self.origin, "tag", "v1.0.0-rc.2")
        self.git(self.origin, "checkout", "-q", "main")
        self.commit(self.origin, "two")
        self.root = os.path.join(self.tmp, "project", "terraform")
        os.makedirs(self.root)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def git(self, cwd, *args):
        return subprocess.run(["git", *args], cwd=cwd, env=self.env, check=True, capture_output=True, text=True)

    def commit(self, repo, name):
        with open(os.path.join(repo, "modules", "stack", "main.tf"), "w") as handle:
            handle.write(f"# {name}\n")
        self.git(repo, "add", "-A")
        self.git(repo, "commit", "-q", "-m", name)

    def fetch(self, ref):
        """The module as terraform init leaves it: a clone of the template at `ref`, with its .git."""
        clone = os.path.join(self.root, ".terraform", "modules", "stack")
        shutil.rmtree(clone, ignore_errors=True)
        os.makedirs(os.path.dirname(clone), exist_ok=True)
        self.git(self.root, "clone", "-q", f"file://{self.origin}", clone)
        self.git(clone, "checkout", "-q", "--detach", ref)
        return clone

    def run_check(self, module_dir=MODULE_DIR):
        return subprocess.run(
            ["bash", SCRIPT, module_dir], cwd=self.root, env=self.env, capture_output=True, text=True, check=False
        )

    def test_a_commit_on_main_passes(self):
        self.fetch("v1.0.0-rc.1")
        result = self.run_check()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("is on main of", result.stdout)

    def test_a_commit_off_main_fails(self):
        self.fetch("v1.0.0-rc.2")
        result = self.run_check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("is not on main", result.stderr)

    def test_a_tag_named_main_never_stands_in_for_the_branch(self):
        self.git(self.origin, "tag", "main", "v1.0.0-rc.2")
        self.fetch("v1.0.0-rc.2")
        self.assertEqual(self.run_check().returncode, 1)

    def test_an_unreachable_repository_fails_closed(self):
        clone = self.fetch("v1.0.0-rc.1")
        self.git(clone, "remote", "set-url", "origin", f"file://{self.tmp}/missing")
        result = self.run_check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("cannot fetch main", result.stderr)

    def test_a_module_without_its_own_git_checkout_fails_even_inside_the_projects_repository(self):
        project = os.path.dirname(self.root)
        self.git(project, "init", "-q", "-b", "main")
        clone = self.fetch("v1.0.0-rc.1")
        shutil.rmtree(os.path.join(clone, ".git"))
        result = self.run_check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("not a git checkout", result.stderr)

    def test_a_missing_module_fails(self):
        self.assertEqual(self.run_check().returncode, 1)

    def test_a_module_of_the_same_repository_passes(self):
        os.makedirs(os.path.join(self.tmp, "project", "modules", "stack"))
        result = self.run_check("../modules/stack")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("part of this repository", result.stdout)


if __name__ == "__main__":
    unittest.main()
