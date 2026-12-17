"""The version the dev worker image is built from (scripts/build-dev-worker-image.sh image_version, baked in as
DEV_WORKER_VERSION: the pinned status's worker version): the tag of the build context's commit, else the short commit,
empty without git; it never fails the build. Local git repositories only (no network, no Docker).

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import os
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(__file__), "..", "..", "..", "..", "scripts", "build-dev-worker-image.sh")
GIT_ENV = {
    "GIT_AUTHOR_NAME": "t",
    "GIT_AUTHOR_EMAIL": "t@example.com",
    "GIT_COMMITTER_NAME": "t",
    "GIT_COMMITTER_EMAIL": "t@example.com",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_TERMINAL_PROMPT": "0",
}


@unittest.skipUnless(shutil.which("git") and shutil.which("bash"), "git and bash needed")
class ImageVersion(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.env = {**os.environ, **GIT_ENV, "HOME": self.tmp}
        self.template = os.path.join(self.tmp, "template")
        os.makedirs(self.template)
        self.git(self.template, "init", "-q", "-b", "main")
        self.commit("one")
        self.git(self.template, "tag", "v1.0.0-rc.11")
        self.commit("two")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def git(self, cwd, *args):
        return subprocess.run(
            ["git", *args], cwd=cwd, env=self.env, check=True, capture_output=True, text=True
        ).stdout.strip()

    def commit(self, name):
        with open(os.path.join(self.template, "file"), "w") as handle:
            handle.write(name)
        self.git(self.template, "add", "-A")
        self.git(self.template, "commit", "-q", "-m", name)

    def version(self, context):
        """image_version of the script, sourced (only its functions: the build itself does not run)."""
        result = subprocess.run(
            ["bash", "-c", 'source "$1" && image_version "$2"', "bash", SCRIPT, context],
            env=self.env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.strip()

    def test_a_tagged_commit_is_its_tag(self):
        self.git(self.template, "checkout", "-q", "--detach", "v1.0.0-rc.11")
        self.assertEqual(self.version(self.template), "v1.0.0-rc.11")

    def test_an_untagged_commit_is_its_short_commit(self):
        self.assertEqual(self.version(self.template), self.git(self.template, "rev-parse", "--short", "HEAD"))

    def test_the_gate_checkout_of_a_pinned_tag_is_the_tag(self):
        # As dev_worker_ops.tf template_checkout: a fresh repository, only the tag's ref fetched (--no-tags), detached
        checkout = os.path.join(self.tmp, "checkout")
        self.git(self.tmp, "init", "-q", checkout)
        self.git(checkout, "remote", "add", "origin", f"file://{self.template}")
        self.git(checkout, "fetch", "-q", "--no-tags", "origin", "+refs/tags/v1.0.0-rc.11:refs/tags/v1.0.0-rc.11")
        self.git(checkout, "-c", "advice.detachedHead=false", "checkout", "-q", "--detach", "refs/tags/v1.0.0-rc.11^{commit}")
        self.assertEqual(self.version(checkout), "v1.0.0-rc.11")

    def test_a_shallow_clone_without_tags_is_the_commit(self):
        clone = os.path.join(self.tmp, "shallow")
        self.git(self.tmp, "clone", "-q", "--depth", "1", "--no-tags", f"file://{self.template}", clone)
        self.assertEqual(self.version(clone), self.git(self.template, "rev-parse", "--short", "HEAD"))

    def test_no_git_is_empty_and_never_fails(self):
        plain = os.path.join(self.tmp, "plain")
        os.makedirs(plain)
        self.assertEqual(self.version(plain), "")


@unittest.skipUnless(shutil.which("bash"), "bash needed")
class SociHost(unittest.TestCase):
    """The SOCI tools run on Linux x86-64 only: elsewhere (a Mac) the script pushes a plain image."""

    def soci_host(self, system, machine):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        fake = os.path.join(tmp, "uname")
        with open(fake, "w") as handle:
            handle.write(f'#!/bin/sh\n[ "$1" = -m ] && echo {machine} || echo {system}\n')
        os.chmod(fake, 0o755)
        result = subprocess.run(
            ["bash", "-c", 'source "$1" && soci_host', "bash", SCRIPT],
            env={**os.environ, "PATH": f"{tmp}:{os.environ['PATH']}"},
            capture_output=True,
            check=False,
        )
        return result.returncode == 0

    def test_only_linux_x86_64(self):
        self.assertTrue(self.soci_host("Linux", "x86_64"))
        self.assertFalse(self.soci_host("Darwin", "arm64"))
        self.assertFalse(self.soci_host("Darwin", "x86_64"))
        self.assertFalse(self.soci_host("Linux", "aarch64"))


if __name__ == "__main__":
    unittest.main()
