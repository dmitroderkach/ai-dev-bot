"""The template update helpers the scheduler, dev-ops and template-apply share (modules/stack/lambda/template_pins.py):
the pure pin bump re-computed byte for byte, the update PR as GitHub shows it, the template's tag, what changed.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import base64
import os
import sys
import unittest
import urllib.parse

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import template_pins  # noqa: E402
from template_pins import NotPinBump, changed_parts, compare_files, pin_bump, tag_commit, update_pr  # noqa: E402

sys.path.pop(0)

TEMPLATE = "example-owner/ai-dev-bot"
PROJECT = "example-owner/example-project"
MAIN_TF = (
    "# docs: https://github.com/example-owner/ai-dev-bot/tree/v1.2.0/docs\n"
    'module "stack" {\n'
    '  source = "git::https://github.com/example-owner/ai-dev-bot.git//modules/stack?ref=v1.2.0"\n'
    "}\n"
)
README = "See https://github.com/example-owner/ai-dev-bot/blob/v1.2.0/docs/SETUP.md\n"
FILES = ["terraform/main.tf", "README.md"]
MAIN = "m" * 40
HEAD = "h" * 40


def modified(*names):
    return [{"filename": name, "status": "modified"} for name in names]


def bumped(text, version="v1.3.0"):
    return text.replace("v1.2.0", version)


class PinBump(unittest.TestCase):
    base = {"terraform/main.tf": MAIN_TF, "README.md": README}

    def head(self, **texts):
        return {**{name: bumped(text) for name, text in self.base.items()}, **texts}

    def test_a_pure_bump_of_every_pin_file(self):
        self.assertEqual(
            pin_bump(TEMPLATE, FILES, modified(*FILES), self.base, self.head()), ("v1.2.0", "v1.3.0")
        )

    def test_release_candidates_both_ways(self):
        rc = {name: bumped(text, "v1.3.0-rc.1") for name, text in self.base.items()}
        self.assertEqual(pin_bump(TEMPLATE, FILES, modified(*FILES), self.base, rc), ("v1.2.0", "v1.3.0-rc.1"))
        final = {name: bumped(text, "v1.3.0") for name, text in self.base.items()}
        self.assertEqual(pin_bump(TEMPLATE, FILES, modified(*FILES), rc, final), ("v1.3.0-rc.1", "v1.3.0"))

    def assert_refused(self, changed, head, base=None, files=FILES, why=""):
        with self.assertRaises(NotPinBump) as refused:
            pin_bump(TEMPLATE, files, changed, base or self.base, head)
        self.assertIn(why, str(refused.exception))

    def test_another_file_is_refused(self):
        self.assert_refused(modified(*FILES, ".github/workflows/ci.yml"), self.head(), why=".github/workflows/ci.yml")

    def test_only_modified_files(self):
        changed = [{"filename": "terraform/main.tf", "status": "modified"}, {"filename": "README.md", "status": "added"}]
        self.assert_refused(changed, self.head(), why="README.md (added)")
        self.assert_refused(
            [{"filename": "terraform/main.tf", "status": "renamed"}], self.head(), files=["terraform/main.tf"]
        )

    def test_any_other_change_in_a_pin_file_is_refused(self):
        sneaky = bumped(MAIN_TF) + 'resource "null_resource" "x" {}\n'
        self.assert_refused(modified(*FILES), self.head(**{"terraform/main.tf": sneaky}), why="terraform/main.tf is not")
        # Another source for the module, with the same version
        moved = bumped(MAIN_TF).replace("example-owner/ai-dev-bot.git", "attacker/ai-dev-bot.git")
        self.assert_refused(modified(*FILES), self.head(**{"terraform/main.tf": moved}))
        # Whitespace counts: byte for byte
        self.assert_refused(modified(*FILES), self.head(**{"README.md": bumped(README) + "\n"}))

    def test_pins_of_two_versions_are_refused(self):
        self.assert_refused(modified(*FILES), self.head(**{"README.md": bumped(README, "v1.4.0")}), why="not one version")

    def test_a_downgrade_or_the_same_version_is_refused(self):
        self.assert_refused(modified(*FILES), self.head(**{name: bumped(t, "v1.1.0") for name, t in self.base.items()}), why="is not above")
        self.assert_refused(modified(*FILES), dict(self.base), why="is not above")

    def test_a_pin_file_left_out_is_refused(self):
        head = {"terraform/main.tf": bumped(MAIN_TF), "README.md": README}
        self.assert_refused(modified("terraform/main.tf"), head, why="README.md pins the template too")

    def test_the_module_source_must_move(self):
        # Only the docs link moves: the module would stay where it was
        self.assert_refused(modified("README.md"), {"README.md": bumped(README)}, base={"README.md": README}, files=["README.md"], why="no module source")

    def test_nothing_changed_or_no_pins_on_main(self):
        self.assert_refused([], self.head(), why="changes nothing")
        self.assert_refused(modified("terraform/main.tf"), {"terraform/main.tf": "x"}, base={"terraform/main.tf": "x"}, files=["terraform/main.tf"], why="main pins no version")

    def test_a_file_missing_on_main(self):
        base = {"terraform/main.tf": MAIN_TF, "README.md": None}
        head = {"terraform/main.tf": bumped(MAIN_TF), "README.md": None}
        self.assertEqual(pin_bump(TEMPLATE, FILES, modified("terraform/main.tf"), base, head), ("v1.2.0", "v1.3.0"))


class FakeGitHub:
    """GET routes of the GitHub API for the update PR and the template's tags."""

    def __init__(self):
        self.pr = {
            "state": "open",
            "merged": False,
            "base": {"ref": "main"},
            "head": {"sha": HEAD, "ref": "template-update", "repo": {"full_name": PROJECT}},
        }
        self.compare = {
            "status": "ahead",
            "ahead_by": 1,
            "behind_by": 0,
            "commits": [{"sha": HEAD, "parents": [{"sha": MAIN}]}],
            "files": modified("terraform/main.tf"),
        }
        self.texts = {MAIN: {"terraform/main.tf": MAIN_TF}, HEAD: {"terraform/main.tf": bumped(MAIN_TF)}}
        self.tags = {"v1.3.0": ("tag", "tag-object", "ahead")}
        self.template_files = ["modules/stack/dev_worker_ops.tf"]
        self.paths = []

    def __call__(self, path):
        self.paths.append(path)
        if path == f"/repos/{PROJECT}/pulls/5":
            return self.pr
        if path == f"/repos/{PROJECT}/git/ref/heads/main":
            return {"object": {"sha": MAIN}}
        if path == f"/repos/{PROJECT}/compare/{MAIN}...{HEAD}":
            return self.compare
        if path.startswith(f"/repos/{PROJECT}/contents/"):
            name, ref = path[len(f"/repos/{PROJECT}/contents/") :].split("?ref=")
            text = self.texts.get(ref, {}).get(urllib.parse.unquote(name))
            if text is None:
                raise NotFound()
            return {"content": base64.b64encode(text.encode()).decode()}
        if path.startswith(f"/repos/{TEMPLATE}/git/ref/tags/"):
            kind, sha, _status = self.tags[urllib.parse.unquote(path.rsplit("/", 1)[1])]
            return {"object": {"type": kind, "sha": sha}}
        if path.startswith(f"/repos/{TEMPLATE}/git/tags/"):
            return {"object": {"type": "commit", "sha": "commit-of-" + path.rsplit("/", 1)[1]}}
        if path.startswith(f"/repos/{TEMPLATE}/compare/") and path.endswith("...main"):
            sha = path[len(f"/repos/{TEMPLATE}/compare/") : -len("...main")]
            found = [t for t in self.tags.values() if sha in (t[1], "commit-of-" + t[1])]
            return {"status": found[0][2] if found else "diverged"}
        if path.startswith(f"/repos/{TEMPLATE}/compare/"):
            return {"files": [{"filename": name} for name in self.template_files]}
        raise AssertionError(f"unexpected GitHub call {path}")


class NotFound(Exception):
    status = 404


class UpdatePr(unittest.TestCase):
    def setUp(self):
        self.github = FakeGitHub()

    def check(self):
        return update_pr(self.github, PROJECT, TEMPLATE, ["terraform/main.tf"], 5)

    def test_the_update_pr(self):
        self.assertEqual(
            self.check(),
            {"pr": self.github.pr, "head": HEAD, "main": MAIN, "current": "v1.2.0", "version": "v1.3.0"},
        )
        # The texts compared: main's head and the PR's head, exactly
        self.assertIn(f"/repos/{PROJECT}/contents/terraform/main.tf?ref={MAIN}", self.github.paths)
        self.assertIn(f"/repos/{PROJECT}/contents/terraform/main.tf?ref={HEAD}", self.github.paths)

    def test_refused(self):
        cases = {
            "closed": lambda g: g.pr.update(state="closed"),
            "merged": lambda g: g.pr.update(merged=True),
            "into another branch": lambda g: g.pr["base"].update(ref="release"),
            "from a fork": lambda g: g.pr["head"].update(repo={"full_name": "someone/example-project"}),
            "from another branch": lambda g: g.pr["head"].update(ref="feature"),
            "behind main": lambda g: g.compare.update(status="diverged", behind_by=1),
            "two commits": lambda g: g.compare.update(commits=g.compare["commits"] * 2, ahead_by=2),
            "on an old main": lambda g: g.compare["commits"][0].update(parents=[{"sha": "o" * 40}]),
            "not a pure bump": lambda g: g.texts[HEAD].update({"terraform/main.tf": bumped(MAIN_TF) + "# x\n"}),
        }
        for name, change in cases.items():
            with self.subTest(case=name):
                self.github = FakeGitHub()
                change(self.github)
                with self.assertRaises(NotPinBump):
                    self.check()


class Tags(unittest.TestCase):
    def test_an_annotated_tag_resolves_to_its_commit(self):
        github = FakeGitHub()
        self.assertEqual(tag_commit(github, TEMPLATE, "v1.3.0"), ("commit-of-tag-object", True))
        self.assertIn(f"/repos/{TEMPLATE}/compare/commit-of-tag-object...main", github.paths)

    def test_a_lightweight_tag_and_one_off_main(self):
        github = FakeGitHub()
        github.tags["v1.3.0"] = ("commit", "c" * 40, "identical")
        self.assertEqual(tag_commit(github, TEMPLATE, "v1.3.0"), ("c" * 40, True))
        github.tags["v1.3.0"] = ("commit", "c" * 40, "diverged")
        self.assertEqual(tag_commit(github, TEMPLATE, "v1.3.0"), ("c" * 40, False))


class Changes(unittest.TestCase):
    def test_the_parts(self):
        self.assertEqual(changed_parts(None), {"gate": None, "image": None, "menu": None})
        self.assertEqual(changed_parts(["docs/SETUP.md"]), {"gate": False, "image": False, "menu": False})
        files = [
            "modules/stack/lambda/template_pins.py",
            "scripts/dev-worker/src/lanes/worker/Worker.ts",
            "scripts/dev-worker/release/setup-telegram.mjs",
        ]
        self.assertEqual(changed_parts(files), {"gate": True, "image": True, "menu": True})
        self.assertEqual(template_pins.menu_files(["scripts/dev-worker/src/constants/botCommands.ts"]), ["scripts/dev-worker/src/constants/botCommands.ts"])
        # Tests are not in the image
        self.assertEqual(changed_parts(["scripts/dev-worker/tests/x.ts"])["image"], False)

    def test_an_unreadable_or_cut_compare_is_unknown(self):
        github = FakeGitHub()
        self.assertEqual(compare_files(github, TEMPLATE, "v1.2.0", "v1.3.0"), ["modules/stack/dev_worker_ops.tf"])
        github.template_files = [f"f{n}" for n in range(template_pins.COMPARE_FILES_MAX)]
        self.assertIsNone(compare_files(github, TEMPLATE, "v1.2.0", "v1.3.0"))

        def failing(_path):
            raise RuntimeError("HTTP 500")

        self.assertIsNone(compare_files(failing, TEMPLATE, "v1.2.0", "v1.3.0"))


if __name__ == "__main__":
    unittest.main()
