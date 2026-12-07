"""dev-worker-publish.yml asks for the worker image's publish after a merge that changes the image's inputs, else for
the plan after a merge that changes the infrastructure: its `on.push.paths` must start with exactly the gate's
definition of the image's inputs (template_pins.IMAGE_PATHS and the exclusions), in GitHub's order (the includes, then
the negations), followed by the infrastructure's inputs (INFRA_PATHS).

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import os
import re
import sys
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
import template_pins  # noqa: E402

del sys.path[0]

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", ".."))
WORKFLOW = os.path.join(ROOT, ".github", "workflows", "dev-worker-publish.yml")


def workflow_paths():
    """The `paths:` list of the workflow's `on: push:` (read as text: no YAML parser in the test environment)."""
    lines = open(WORKFLOW, encoding="utf-8").read().splitlines()
    start = lines.index("on:")
    paths_at = next(i for i in range(start, len(lines)) if lines[i].strip() == "paths:")
    found = []
    for line in lines[paths_at + 1 :]:
        match = re.fullmatch(r"\s+- '([^']+)'", line)
        if not match:
            break
        found.append(match.group(1))
    return found


# The stack's Terraform and what it deploys (the module's Lambdas, the gate's scripts), without the tests
INFRA_PATHS = ["terraform/**", "modules/stack/**", "!modules/stack/tests/**", "!modules/stack/lambda/tests/**"]


def glob(path):
    """A path of template_pins as a GitHub path filter: a directory (trailing /) as everything under it."""
    return path + "**" if path.endswith("/") else path


def expected_paths():
    """The gate's image inputs as GitHub path filters, the exclusions negated after them."""
    return (
        [glob(path) for path in template_pins.IMAGE_PATHS]
        + ["!" + glob(path) for path in template_pins.IMAGE_EXCLUDED_PATHS]
        + ["!**" + part + "**" for part in template_pins.IMAGE_EXCLUDED_PARTS]
        + ["!**/*" + suffix for suffix in template_pins.IMAGE_EXCLUDED_SUFFIXES]
    )


def github_matches(name, patterns):
    """GitHub's path filter: the last pattern that matches decides (`!`: excluded); `**` any path, `*` no `/`."""
    included = False
    for pattern in patterns:
        negated = pattern.startswith("!")
        body = pattern[1:] if negated else pattern
        regex = "".join(
            ".*" if token == "**" else "[^/]*" if token == "*" else re.escape(token)
            for token in re.split(r"(\*\*|\*)", body)
        )
        if re.fullmatch(regex, name):
            included = not negated
    return included


class PublishWorkflowPaths(unittest.TestCase):
    def test_the_paths_are_the_gates_image_inputs_in_order(self):
        self.assertEqual(workflow_paths(), expected_paths() + INFRA_PATHS)

    def test_an_infrastructure_change_triggers_the_workflow_and_a_test_does_not(self):
        patterns = workflow_paths()
        for name in ["terraform/main.tf", "modules/stack/dev_worker.tf", "modules/stack/lambda/dev_bot.py"]:
            self.assertTrue(github_matches(name, patterns), name)
        for name in ["modules/stack/lambda/tests/test_dev_bot.py", "modules/stack/tests/gate_boundary.tftest.hcl"]:
            self.assertFalse(github_matches(name, patterns), name)

    def test_the_paths_select_the_files_the_gate_counts_as_image_inputs(self):
        names = [
            "scripts/dev-worker/src/lanes/fast-lane/FastLane.ts",
            "scripts/dev-worker/src/i18n/uk/menu.ts",
            "scripts/dev-worker/package.json",
            "scripts/dev-worker/package-lock.json",
            "scripts/dev-worker/release/setup-telegram.mjs",
            "modules/stack/dev-worker/Dockerfile",
            "scripts/build-dev-worker-image.sh",
            "scripts/dev-worker/tests/fast-lane.test.ts",
            "scripts/dev-worker/tests/fixtures/fast-lane/answer.json",
            "scripts/dev-worker/src/test-utils/MemoryS3.ts",
            "scripts/dev-worker/vitest.config.ts",
            "scripts/dev-worker/src/services/__tests__/__mocks__/VoiceService.mock.ts",
            "scripts/dev-worker/src/core/Clock.test.ts",
            "modules/stack/dev_worker.tf",
            "modules/stack/lambda/dev_bot.py",
            "docs/DEV_WORKER.md",
            "scripts/build-dev-worker-image.sh.bak",
        ]
        patterns = expected_paths()
        self.assertEqual(
            [name for name in names if github_matches(name, patterns)], template_pins.image_files(names)
        )
        self.assertEqual(len(template_pins.image_files(names)), 7)


if __name__ == "__main__":
    unittest.main()
