"""The template update helpers the scheduler, dev-ops and template-apply share (modules/stack/lambda/template_pins.py):
the pure pin bump re-computed byte for byte, the update PR as GitHub shows it, the template's tag, what changed.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import base64
import glob
import os
import sys
import unittest
import urllib.parse

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import template_pins  # noqa: E402
from template_pins import (  # noqa: E402
    NotPinBump,
    compare_files,
    gate_change,
    pin_bump,
    published_steps,
    tag_commit,
    update_pr,
)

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
        self.assert_refused([], self.head(), why="changes no files")
        self.assert_refused(modified("terraform/main.tf"), {"terraform/main.tf": "x"}, base={"terraform/main.tf": "x"}, files=["terraform/main.tf"], why="main pins no version")

    def test_a_file_missing_on_main(self):
        base = {"terraform/main.tf": MAIN_TF, "README.md": None}
        head = {"terraform/main.tf": bumped(MAIN_TF), "README.md": None}
        self.assertEqual(pin_bump(TEMPLATE, FILES, modified("terraform/main.tf"), base, head), ("v1.2.0", "v1.3.0"))


# A project's workflow that calls the template's reusable workflows and runs its composite actions as steps of its own
# on-call job (docs/ONCALL.md, "Agent runs in a project")
CALLER = (
    "jobs:\n"
    "  language:\n"
    "    uses: example-owner/ai-dev-bot/.github/workflows/chat-language.yml@v1.2.0\n"
    "  agent:\n"
    "    uses: 'example-owner/ai-dev-bot/.github/workflows/agent-run.yml@v1.2.0'\n"
    "  other:\n"
    "    uses: example-owner/other/.github/workflows/agent-run.yml@v1.2.0\n"
    "  oncall:\n"
    "    steps:\n"
    "      - uses: example-owner/ai-dev-bot/.github/actions/chat-language@v1.2.0\n"
    "      - name: Send the report\n"
    "        uses: \"example-owner/ai-dev-bot/.github/actions/agent-run@v1.2.0\"\n"
    "      - uses: example-owner/other/.github/actions/agent-run@v1.2.0\n"
)
PINNED = 4
CALLER_FILE = ".github/workflows/oncall.yml"


class WorkflowPins(unittest.TestCase):
    """The `uses:` pin of the template's reusable workflows: found, rewritten and bumped like the module source."""

    def test_found_and_rewritten_with_the_other_pins(self):
        self.assertEqual(template_pins.find_pins(CALLER, TEMPLATE), ["v1.2.0"] * PINNED)
        self.assertEqual(template_pins.module_pins(CALLER, TEMPLATE), [])
        for version in ("v1.3.0-rc.1", "v1.3.0"):
            rewritten = template_pins.rewrite_pins(CALLER, TEMPLATE, version)
            self.assertEqual(template_pins.find_pins(rewritten, TEMPLATE), [version] * PINNED)
            self.assertIn(f"agent-run.yml@{version}'", rewritten)
            self.assertIn(f"actions/chat-language@{version}\n", rewritten)
            self.assertIn(f'actions/agent-run@{version}"', rewritten)
            # Another repository's workflow and action keep their pins
            self.assertIn("example-owner/other/.github/workflows/agent-run.yml@v1.2.0", rewritten)
            self.assertIn("example-owner/other/.github/actions/agent-run@v1.2.0", rewritten)

    def test_only_the_template_itself_at_a_version(self):
        others = [
            "uses: someone/ai-dev-bot/.github/workflows/agent-run.yml@v9.0.0",
            "uses: example-owner/ai-dev-bot-fork/.github/workflows/agent-run.yml@v9.0.0",
            "uses: attacker/example-owner/ai-dev-bot/.github/workflows/agent-run.yml@v9.0.0",
            "uses: xexample-owner/ai-dev-bot/.github/workflows/agent-run.yml@v9.0.0",
            "uses: example-owner/ai-dev-bot/.github/workflows/agent-run.yml@main",
            "uses: example-owner/ai-dev-bot/.github/workflows/agent-run.yml@" + "a" * 40,
            "uses: ./.github/workflows/agent-run.yml",
            "uses: someone/ai-dev-bot/.github/actions/agent-run@v9.0.0",
            "uses: attacker/example-owner/ai-dev-bot/.github/actions/agent-run@v9.0.0",
            "uses: example-owner/ai-dev-bot/.github/actions/agent-run@main",
            "uses: example-owner/ai-dev-bot/.github/actions/agent-run/sub@v9.0.0",
            "uses: ./.github/actions/agent-run",
        ]
        for text in others:
            self.assertEqual(template_pins.find_pins(text, TEMPLATE), [], text)
        # Not inside a longer version (the same end rule as the module source)
        for text in (
            "uses: example-owner/ai-dev-bot/.github/workflows/agent-run.yml@v1.2.0-beta\n",
            "uses: example-owner/ai-dev-bot/.github/actions/agent-run@v1.2.0-beta\n",
        ):
            self.assertEqual(template_pins.find_pins(text, TEMPLATE), [])
            self.assertEqual(template_pins.rewrite_pins(text, TEMPLATE, "v1.3.0"), text)

    def test_a_pure_bump_with_the_caller_workflow(self):
        files = ["terraform/main.tf", CALLER_FILE]
        base = {"terraform/main.tf": MAIN_TF, CALLER_FILE: CALLER}
        for version in ("v1.3.0-rc.1", "v1.3.0"):
            head = {name: template_pins.rewrite_pins(text, TEMPLATE, version) for name, text in base.items()}
            self.assertEqual(pin_bump(TEMPLATE, files, modified(*files), base, head), ("v1.2.0", version))

    def test_the_caller_workflow_left_out_or_alone_is_refused(self):
        files = ["terraform/main.tf", CALLER_FILE]
        base = {"terraform/main.tf": MAIN_TF, CALLER_FILE: CALLER}
        head = {"terraform/main.tf": bumped(MAIN_TF), CALLER_FILE: CALLER}
        with self.assertRaises(NotPinBump) as refused:
            pin_bump(TEMPLATE, files, modified("terraform/main.tf"), base, head)
        self.assertIn(f"{CALLER_FILE} pins the template too", str(refused.exception))
        # Only the workflow moves: the module would stay where it was
        with self.assertRaises(NotPinBump) as refused:
            pin_bump(TEMPLATE, [CALLER_FILE], modified(CALLER_FILE), {CALLER_FILE: CALLER}, {CALLER_FILE: template_pins.rewrite_pins(CALLER, TEMPLATE, "v1.3.0")})
        self.assertIn("no module source", str(refused.exception))

    def test_a_caller_without_pins_stays_out_of_the_bump(self):
        # The on-call workflow is an update file whether or not it calls the template (modules/stack: oncall_workflow)
        files = ["terraform/main.tf", CALLER_FILE]
        plain = "jobs:\n  checks:\n    runs-on: ubuntu-latest\n"
        base = {"terraform/main.tf": MAIN_TF, CALLER_FILE: plain}
        head = {"terraform/main.tf": bumped(MAIN_TF), CALLER_FILE: plain}
        self.assertEqual(pin_bump(TEMPLATE, files, modified("terraform/main.tf"), base, head), ("v1.2.0", "v1.3.0"))
        with self.assertRaises(NotPinBump):
            pin_bump(TEMPLATE, files, modified(*files), base, head)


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
    def test_the_gate(self):
        self.assertIsNone(gate_change(None))
        self.assertFalse(gate_change(["docs/SETUP.md", "scripts/dev-worker/src/lanes/worker/Worker.ts"]))
        self.assertTrue(gate_change(["modules/stack/lambda/template_pins.py"]))

    def test_image_files_are_what_the_image_holds_without_tests(self):
        files = [
            "modules/stack/dev-worker/Dockerfile",
            "modules/stack/dev-worker/entrypoint.sh",
            "scripts/dev-worker/src/lanes/worker/Worker.ts",
            "scripts/dev-worker/system-prompt.md",
            "scripts/dev-worker/package-lock.json",
            "scripts/build-dev-worker-image.sh",
            "scripts/dev-worker/tests/harness.ts",
            "scripts/dev-worker/src/di/__tests__/container.test.ts",
            "scripts/dev-worker/src/test-utils/fakes.ts",
            "scripts/dev-worker/project.test.mjs",
            "scripts/dev-worker/vitest.config.ts",
            "scripts/oncall/run.sh",
            "modules/stack/dev_worker.tf",
            "docs/DEV_WORKER.md",
        ]
        self.assertEqual(template_pins.image_files(files), files[:6])
        self.assertEqual(template_pins.image_files([{"filename": "scripts/dev-worker/dev-ops.sh"}]), ["scripts/dev-worker/dev-ops.sh"])

    def test_telegram_files_are_what_the_setup_runs_and_sets_from(self):
        files = [
            "scripts/dev-worker/release/setup-telegram.mjs",
            "scripts/dev-worker/src/constants/botCommands.ts",
            "modules/stack/dev_worker_ops.tf",
            "modules/stack/dev_worker.tf",
            "modules/stack/main.tf",
            "scripts/dev-worker/src/lanes/worker/Worker.ts",
            "modules/stack/fast_lane.tf",
            "docs/SETUP.md",
        ]
        self.assertEqual(template_pins.telegram_files(files), files[:5])

    def test_telegram_files_include_the_chat_menus_sources(self):
        # The fast lane telegram-setup invokes sets the chat menu from these: a changed menu text runs the bot step
        menu = [
            "scripts/dev-worker/src/i18n/en/menu.ts",
            "scripts/dev-worker/src/i18n/uk/menu.ts",
            "scripts/dev-worker/src/i18n/pl/menu.ts",
            "scripts/dev-worker/src/services/chat/ChatMenu.ts",
            "scripts/dev-worker/src/services/limits/LimitSimulationScope.ts",
            "scripts/dev-worker/src/constants/limits.ts",
        ]
        others = [
            # `*` is one path segment, and the file name is exact
            "scripts/dev-worker/src/i18n/en/sub/menu.ts",
            "scripts/dev-worker/src/i18n/en/menus.ts",
            "scripts/dev-worker/src/i18n/en/chat.ts",
            "scripts/dev-worker/src/i18n/menu.ts",
            "scripts/dev-worker/src/services/chat/ChatMenu.test.ts",
            "scripts/dev-worker/src/lanes/fast-lane/chat/FastLaneChatMenu.ts",
        ]
        self.assertEqual(template_pins.telegram_files(menu + others), menu)

    def test_the_chat_menus_sources_exist(self):
        # Every exact path and every pattern of TELEGRAM_PATHS names a file of this repository
        root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", ".."))
        for path in template_pins.TELEGRAM_PATHS:
            with self.subTest(path=path):
                self.assertTrue(glob.glob(os.path.join(root, path)), path)

    def test_an_unreadable_or_cut_compare_is_unknown(self):
        github = FakeGitHub()
        self.assertEqual(compare_files(github, TEMPLATE, "v1.2.0", "v1.3.0"), ["modules/stack/dev_worker_ops.tf"])
        github.template_files = [f"f{n}" for n in range(template_pins.COMPARE_FILES_MAX)]
        self.assertIsNone(compare_files(github, TEMPLATE, "v1.2.0", "v1.3.0"))

        def failing(_path):
            raise RuntimeError("HTTP 500")

        self.assertIsNone(compare_files(failing, TEMPLATE, "v1.2.0", "v1.3.0"))


V6, V7, V8 = "6" * 40, "7" * 40, "8" * 40


def published(commit, tag):
    return {"step": "dev-worker", "template": TEMPLATE, "tag": tag, "commit": commit, "build_id": "b:1"}


class Spans:
    """The template's compares by commit: (base, head) -> (status, files), or an exception."""

    def __init__(self, spans):
        self.spans = spans
        self.paths = []

    def __call__(self, path):
        self.paths.append(path)
        base, head = path[len(f"/repos/{TEMPLATE}/compare/") :].split("...")
        answer = self.spans[(base, head)]
        if isinstance(answer, Exception):
            raise answer
        status, files = answer
        return {"status": status, "files": [{"filename": name} for name in files]}


class PublishedSteps(unittest.TestCase):
    """Whether a template update runs the image and the bot's setup: one compare from each record's commit to the new
    tag's commit over the whole span, the step's inputs in it; fail safe."""

    def steps(self, spans, image=None, telegram=None, tag_sha=V8):
        return published_steps(Spans(spans), TEMPLATE, {"image": image, "telegram": telegram}, tag_sha)

    def test_unchanged_inputs_over_the_span_run_nothing(self):
        """(a) Recorded v6, update to v8, none of the steps' inputs changed anywhere in v6..v8."""
        spans = {(V6, V8): ("ahead", ["docs/SETUP.md", "modules/stack/fast_lane.tf"])}
        steps = self.steps(spans, published(V6, "v1.0.6"), published(V6, "v1.0.6"))
        self.assertEqual(steps, {
            "image": {"run": False, "from": "v1.0.6", "why": "unchanged"},
            "telegram": {"run": False, "from": "v1.0.6", "why": "unchanged"},
        })

    def test_a_change_in_a_skipped_version_still_runs_the_step(self):
        """(b) v7 changed an image file and was never published, v8 changes only infrastructure: the one compare v6..v8
        holds the v7 change, so the image is built; the bot's inputs did not change."""
        spans = {(V6, V8): ("ahead", ["scripts/dev-worker/src/lanes/worker/Worker.ts", "modules/stack/fast_lane.tf"])}
        github = Spans(spans)
        steps = published_steps(github, TEMPLATE, {"image": published(V6, "v1.0.6"), "telegram": published(V6, "v1.0.6")}, V8)
        self.assertEqual(steps["image"], {"run": True, "from": "v1.0.6", "why": "changed"})
        self.assertEqual(steps["telegram"], {"run": False, "from": "v1.0.6", "why": "unchanged"})
        # One compare for both records of the same commit
        self.assertEqual(github.paths, [f"/repos/{TEMPLATE}/compare/{V6}...{V8}"])

    def test_several_versions_without_a_publish_then_an_update_on_the_same_commit(self):
        """youtube-pip: the pins moved rc.3 → rc.7 without a publish; the image and the bot are from rc.3. The update's
        own compare (rc.7 → rc.8) is empty, the records' span is not."""
        spans = {(V6, V8): ("ahead", ["scripts/dev-worker/src/x.ts", "scripts/dev-worker/release/setup-telegram.mjs"])}
        steps = self.steps(spans, published(V6, "v1.0.0-rc.3"), published(V6, "v1.0.0-rc.3"))
        self.assertTrue(steps["image"]["run"] and steps["telegram"]["run"])
        self.assertEqual(steps["image"]["from"], "v1.0.0-rc.3")

    def test_a_record_of_the_new_commit_runs_nothing_without_a_compare(self):
        github = Spans({})
        steps = published_steps(github, TEMPLATE, {"image": published(V8, "v1.0.8"), "telegram": published(V8, "v1.0.8")}, V8)
        self.assertFalse(steps["image"]["run"] or steps["telegram"]["run"])
        self.assertEqual(github.paths, [])

    def test_no_record_runs_the_step(self):
        for record in (None, "not a dict", {"template": TEMPLATE, "commit": "main"}, {**published(V6, "v1.0.6"), "template": "other/template"}, {**published(V6, "v1.0.6"), "template": ""}):
            steps = self.steps({}, record, record)
            self.assertEqual(steps["image"], {"run": True, "from": None, "why": "none"}, record)

    def test_an_unreadable_cut_or_diverged_compare_runs_the_step(self):
        for answer in (RuntimeError("HTTP 404"), ("ahead", [f"f{n}" for n in range(template_pins.COMPARE_FILES_MAX)]), ("behind", []), ("diverged", [])):
            steps = self.steps({(V7, V8): answer}, published(V7, "v1.0.7"), published(V7, "v1.0.7"))
            self.assertEqual(steps["image"], {"run": True, "from": "v1.0.7", "why": "unreadable"}, answer)
            self.assertEqual(steps["telegram"]["run"], True)

    def test_no_tag_commit_runs_the_step(self):
        steps = self.steps({}, published(V6, "v1.0.6"), published(V6, None), tag_sha=None)
        self.assertEqual(steps["image"], {"run": True, "from": "v1.0.6", "why": "unreadable"})
        # A record without a tag shows its short commit
        self.assertEqual(steps["telegram"]["from"], "6666666")


if __name__ == "__main__":
    unittest.main()
