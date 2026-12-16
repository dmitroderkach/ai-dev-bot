"""The gate bundle (modules/stack/dev_worker_ops.tf, data.archive_file.gate_bundle / aws_s3_object.gate_bundle /
local.gate_bundle_fetch): the gate's builds take their files from one zip in the ops bucket under the key of its sha256,
checked against that sha256 before anything of it runs, instead of embedding them into the buildspecs (CodeBuild takes
at most 25600 characters: modules/stack/tests/buildspec_size.tftest.hcl checks the lengths).

A check over the sources, and the fetch command itself run against a fake `aws` (local files, no network).

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import hashlib
import os
import re
import shutil
import subprocess
import tempfile
import unittest
import zipfile

from test_candidate_policies import all_tf, block, source, statements

STACK = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
OPS = "dev_worker_ops.tf"
# Every CodeBuild project that runs a file of the bundle, and the file declaring it
GATE_BUILDS = {
    "tf_plan": OPS,
    "tf_apply": OPS,
    "image_publish": OPS,
    "telegram_setup": OPS,
    "github_gate": OPS,
    "image_candidate": "candidate.tf",
    "template_apply": OPS,
}


def bundle_files():
    """{name in the zip: path in the module} of data.archive_file.gate_bundle."""
    archive = block(source(OPS), 'data "archive_file" "gate_bundle"')
    return dict(re.findall(r'"([\w.-]+)"\s*=\s*"([\w./-]+)"', archive))


def fetch_command():
    match = re.search(r'^  gate_bundle_fetch = "(.*)"$', source(OPS), re.M)
    return match.group(1)


def project(name):
    return block(source(GATE_BUILDS[name]), f'resource "aws_codebuild_project" "{name}"')


class Sources(unittest.TestCase):
    def test_the_bundle_holds_every_file_the_builds_run(self):
        files = bundle_files()
        self.assertEqual(
            files,
            {
                "plan.sh": "gate/plan.sh",
                "apply.sh": "gate/apply.sh",
                "module-on-main.sh": "gate/module-on-main.sh",
                "report.py": "gate/report.py",
                "github_gate.py": "codebuild/github_gate.py",
                "gate_messages.py": "lambda/gate_messages.py",
                "template_apply.py": "gate/template_apply.py",
                "template_pins.py": "lambda/template_pins.py",
                "github_checks.py": "lambda/github_checks.py",
                "published.py": "gate/published.py",
            },
        )
        for path in files.values():
            self.assertTrue(os.path.isfile(os.path.join(STACK, path)), path)
        # Whatever a buildspec or a gate script runs from /tmp/gate comes from the bundle
        texts = list(all_tf().values()) + [source(os.path.join("gate", name)) for name in os.listdir(os.path.join(STACK, "gate")) if name.endswith((".sh", ".py"))]
        used = {name for text in texts for name in re.findall(r"/tmp/gate/([\w.-]+)", text)}
        self.assertTrue(used)
        self.assertLessEqual(used, set(files))

    def test_nothing_is_embedded_in_a_buildspec(self):
        for name, text in all_tf().items():
            with self.subTest(file=name):
                self.assertNotRegex(text, r"base64(encode|gzip)\(file\(|filebase64\(")

    def test_the_fetch_checks_the_sha256_before_unzipping(self):
        command = fetch_command()
        self.assertIn("'s3://${aws_s3_object.gate_bundle.bucket}/${aws_s3_object.gate_bundle.key}'", command)
        check = "echo '${data.archive_file.gate_bundle.output_sha256}  /tmp/gate-bundle.zip' | sha256sum -c --quiet -"
        self.assertIn(check, command)
        self.assertLess(command.index(check), command.index("unzip"))
        # One && chain: a failed download or check runs nothing after it
        self.assertNotIn(";", command)
        self.assertNotIn("||", command)
        bundle = block(source(OPS), 'resource "aws_s3_object" "gate_bundle"')
        self.assertIn('key         = "gate-bundle/${data.archive_file.gate_bundle.output_sha256}.zip"', bundle)
        self.assertIn("create_before_destroy = true", bundle)

    def test_every_gate_build_fetches_it(self):
        self.assertIn("local.gate_bundle_fetch,", block(source(OPS), "gate_scripts = ["))
        for name in GATE_BUILDS:
            with self.subTest(project=name):
                text = project(name)
                self.assertRegex(text, r"local\.gate_bundle_fetch,|concat\(local\.gate_scripts,")
                # It runs a file of the bundle: a gate script or a phrase (local.gate_message)
                self.assertRegex(text, r"/tmp/gate/|\$\{local\.gate_message\}")

    def test_the_gate_builds_read_the_bundle_and_nobody_writes_it(self):
        for name, file in GATE_BUILDS.items():
            with self.subTest(role=name):
                policy = block(source(file), f'resource "aws_iam_role_policy" "{name}"')
                reads = [s for s in statements(policy) if "gate-bundle/" in s]
                self.assertEqual(len(reads), 1)
                self.assertIn('Action   = "s3:GetObject"', reads[0])
                self.assertIn('Resource = "${aws_s3_bucket.dev_ops.arn}/gate-bundle/*"', reads[0])
        # No grant on the ops bucket reaches gate-bundle/ except those reads (the worker's role denies writes to the
        # whole bucket; the boundary denies tf-apply, whose project_apply allows s3:* on <project>-*, anything but reads)
        checked = 0
        for name, text in all_tf().items():
            for header in re.findall(r'resource "aws_iam_(?:role_)?policy" "\w+" \{', text):
                for statement in statements(block(text, header)):
                    if "aws_s3_bucket.dev_ops.arn" not in statement or '"Deny"' in statement:
                        continue
                    checked += 1
                    with self.subTest(file=name, statement=statement):
                        self.assertNotIn('dev_ops.arn}/*"', statement)
                        if "gate-bundle/" in statement:
                            self.assertIn('Action   = "s3:GetObject"', statement)
        self.assertGreater(checked, len(GATE_BUILDS))

    def test_it_is_a_gate_address_and_never_expires(self):
        self.assertIn('"aws_s3_object.gate_bundle"', block(source(OPS), "gate_addresses = ["))
        lifecycle = block(source(OPS), 'resource "aws_s3_bucket_lifecycle_configuration" "dev_ops"')
        prefixes = re.search(r"for_each = (.*?)\n", lifecycle).group(1)
        self.assertNotIn("gate-bundle", prefixes)
        # The rule for every object only aborts uploads
        everything = lifecycle[lifecycle.index("filter {}") :]
        self.assertNotIn("expiration", everything)

    def test_the_task_definitions_keep_a_revision(self):
        for file, name in (("dev_worker.tf", "dev_worker"), ("candidate.tf", "dev_worker_candidate")):
            with self.subTest(task_definition=name):
                self.assertIn(
                    "create_before_destroy = true", block(source(file), f'resource "aws_ecs_task_definition" "{name}"')
                )


@unittest.skipUnless(shutil.which("bash") and shutil.which("unzip") and shutil.which("sha256sum"), "bash, unzip, sha256sum")
class Fetch(unittest.TestCase):
    """The fetch command as the buildspecs run it, /tmp/ moved into a temporary directory and `aws s3 cp` faked."""

    BUCKET = "example-project-prod-dev-ops-123456789012"

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.store = os.path.join(self.tmp, "store")
        os.makedirs(self.store)
        bin_dir = os.path.join(self.tmp, "bin")
        os.makedirs(bin_dir)
        fake = os.path.join(bin_dir, "aws")
        with open(fake, "w") as handle:
            # aws s3 cp --quiet s3://<bucket>/<key> <file>: the object from the store (missing: fails, as S3 does)
            handle.write('#!/usr/bin/env bash\n[ "$1 $2 $3" = "s3 cp --quiet" ] || exit 2\ncp "$STORE/${4#s3://}" "$5"\n')
        os.chmod(fake, 0o755)
        self.env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "STORE": self.store}
        self.root = os.path.join(self.tmp, "root") + "/"
        os.makedirs(self.root)
        # The zip as data.archive_file builds it: the module's files under their names in the bundle
        self.zip_path = os.path.join(self.tmp, "gate_bundle.zip")
        with zipfile.ZipFile(self.zip_path, "w") as archive:
            for name, path in sorted(bundle_files().items()):
                archive.write(os.path.join(STACK, path), name)
        with open(self.zip_path, "rb") as handle:
            self.sha = hashlib.sha256(handle.read()).hexdigest()
        self.key = f"gate-bundle/{self.sha}.zip"

    def put(self, key, path):
        os.makedirs(os.path.dirname(os.path.join(self.store, self.BUCKET, key)), exist_ok=True)
        shutil.copy(path, os.path.join(self.store, self.BUCKET, key))

    def run_fetch(self, sha=None):
        command = (
            fetch_command()
            .replace("${aws_s3_object.gate_bundle.bucket}", self.BUCKET)
            .replace("${aws_s3_object.gate_bundle.key}", self.key)
            .replace("${data.archive_file.gate_bundle.output_sha256}", sha or self.sha)
            .replace("/tmp/", self.root)
        )
        self.assertNotIn("${", command)
        return subprocess.run(["bash", "-c", command], env=self.env, capture_output=True, text=True)

    def test_the_bundle_lands_in_tmp_gate(self):
        self.put(self.key, self.zip_path)
        os.makedirs(os.path.join(self.root, "gate"))
        with open(os.path.join(self.root, "gate", "stale.sh"), "w") as handle:
            handle.write("left over")
        done = self.run_fetch()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(sorted(os.listdir(os.path.join(self.root, "gate"))), sorted(bundle_files()))
        for name, path in bundle_files().items():
            with open(os.path.join(self.root, "gate", name), "rb") as got, open(os.path.join(STACK, path), "rb") as want:
                self.assertEqual(got.read(), want.read(), name)
        # The phrases run as the buildspecs' result lines do
        phrase = subprocess.run(
            ["python3", "-I", os.path.join(self.root, "gate", "gate_messages.py"), "publish.done", "image=dev-worker", "ref=abc1234"],
            env={k: v for k, v in os.environ.items() if k != "GATE_LANGUAGE"},
            capture_output=True,
            text=True,
        )
        self.assertEqual(phrase.stdout.strip(), "✅ Image dev-worker:latest published from main@abc1234")

    def test_a_swapped_object_is_refused(self):
        other = os.path.join(self.tmp, "other.zip")
        with zipfile.ZipFile(other, "w") as archive:
            archive.writestr("plan.sh", "echo pwned\n")
        self.put(self.key, other)
        done = self.run_fetch()
        self.assertNotEqual(done.returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.root, "gate")))

    def test_another_sha_is_refused(self):
        self.put(self.key, self.zip_path)
        done = self.run_fetch(sha="0" * 64)
        self.assertNotEqual(done.returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.root, "gate")))

    def test_a_missing_object_fails(self):
        done = self.run_fetch()
        self.assertNotEqual(done.returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.root, "gate")))


if __name__ == "__main__":
    unittest.main()
