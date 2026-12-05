"""dev-ops merge requests: which changed paths are marked ⚠️ (the template's defaults and merge_sensitive_paths).

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import importlib
import os
import sys
import types
import unittest
from unittest import mock

LAMBDA_DIR = os.path.join(os.path.dirname(__file__), "..")
ENV = {
    "TF_PLAN_PROJECT": "plan",
    "IMAGE_BUILD_PROJECT": "build",
    "OPS_BUCKET": "ops",
    "ONCALL_SECRET_ARN": "oncall",
    "GITHUB_REPO": "example-owner/example-project",
    "CANDIDATES_REPO_URL": "candidates",
}


def load_dev_ops(extra=""):
    """Import dev_ops with a stub boto3 and the project's extra paths in MERGE_SENSITIVE_PATHS."""
    stubs = {"boto3": types.SimpleNamespace(client=lambda *_args, **_kwargs: mock.MagicMock())}
    with mock.patch.dict(sys.modules, stubs), mock.patch.dict(os.environ, {**ENV, "MERGE_SENSITIVE_PATHS": extra}):
        sys.path.insert(0, LAMBDA_DIR)
        try:
            sys.modules.pop("dev_ops", None)
            return importlib.import_module("dev_ops")
        finally:
            sys.path.remove(LAMBDA_DIR)


def marked(module, names):
    return [name for name in names if name.startswith(module.SENSITIVE_PATHS)]


class SensitivePaths(unittest.TestCase):
    def test_template_code_is_marked_and_no_project_file_by_default(self):
        module = load_dev_ops()
        names = ["modules/stack/lambda/dev_ops.py", "docs/SETUP.md", "vite.config.ts", "package.json"]
        self.assertEqual(marked(module, names), ["modules/stack/lambda/dev_ops.py", "package.json"])

    def test_project_paths_are_added(self):
        module = load_dev_ops(" vite.config.ts, src/build/ ,")
        names = ["vite.config.ts", "src/build/release.ts", "src/app.ts"]
        self.assertEqual(marked(module, names), ["vite.config.ts", "src/build/release.ts"])
        self.assertEqual(module.SENSITIVE_PATHS[: len(module.DEFAULT_SENSITIVE_PATHS)], module.DEFAULT_SENSITIVE_PATHS)

    def test_a_default_is_not_repeated(self):
        module = load_dev_ops("modules/,CLAUDE.md")
        self.assertEqual(module.SENSITIVE_PATHS, module.DEFAULT_SENSITIVE_PATHS)


if __name__ == "__main__":
    unittest.main()
