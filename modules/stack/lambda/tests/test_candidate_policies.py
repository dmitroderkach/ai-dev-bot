"""Guards of the candidate test path in the module's Terraform (modules/stack/*.tf, candidate.tf): what decides that a
candidate runs must stay out of reach of every role outside the gate. A check over the sources, so it fails in CI the
moment a statement or address disappears.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import glob
import os
import re
import unittest

STACK = os.path.join(os.path.dirname(__file__), "..", "..")


def source(name):
    with open(os.path.join(STACK, name), encoding="utf-8") as handle:
        return handle.read()


def block(text, header):
    """The body of the Terraform block that starts with `header` (brace matched)."""
    start = text.index(header)
    depth = 0
    for index in range(text.index("{", start), len(text)):
        if text[index] == "{":
            depth += 1
        elif text[index] == "}":
            depth -= 1
            if depth == 0:
                return text[start : index + 1]
    raise ValueError(f"unclosed block {header}")


def statements(policy_block):
    """The IAM statements of a jsonencode'd policy block, as source text (one per `{ … }` of the Statement list, or of
    every list of a `concat(…)`). A Statement that is a local (`Statement = local.x`: the gate's boundary) is that
    local's expression in the module's sources, and so is a whole policy that is a local (`policy = local.x`: the
    worker's policy, shared by its ECS and its Hetzner role)."""
    whole = re.search(r"\n\s+policy\s*=\s*local\.(\w+)\s*\n", policy_block)
    if whole and "Statement" not in policy_block:
        text = "\n".join(all_tf().values())
        policy_block = text[re.search(rf"\n\s+{whole.group(1)}\s*=\s*", text).end() :]
    body = policy_block[policy_block.index("Statement") :]
    named = re.match(r"Statement\s*=\s*local\.(\w+)\s*\n", body)
    if named:
        text = "\n".join(all_tf().values())
        body = text[re.search(rf"\n\s+{named.group(1)}\s*=\s*", text).end() :]
    body = body[re.search(r"[\[(]", body).end() :]
    found, depth, nesting, start = [], 0, 0, None
    for index, char in enumerate(body):
        if char == "{":
            if depth == 0:
                start = index
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                found.append(body[start : index + 1])
        elif char in "[(" and depth == 0:
            nesting += 1
        elif char in "])" and depth == 0:
            if nesting == 0:
                break
            nesting -= 1
    return found


def all_tf():
    return {os.path.basename(path): source(os.path.basename(path)) for path in glob.glob(os.path.join(STACK, "*.tf"))}


class CandidatePolicies(unittest.TestCase):
    def test_the_worker_task_role_denies_writing_the_candidate_record(self):
        policy = block(source("dev_worker.tf"), 'resource "aws_iam_role_policy" "dev_worker_task"')
        denies = [s for s in statements(policy) if re.search(r'Effect\s*=\s*"Deny"', s)]
        guard = [s for s in denies if "state/candidate.json" in s]
        self.assertEqual(len(guard), 1, "dev_worker_task must explicitly deny writing state/candidate.json")
        self.assertIn('"s3:PutObject"', guard[0])
        self.assertIn('"s3:DeleteObject"', guard[0])
        # …and every object of the ops bucket, where the record really lives
        self.assertIn("${aws_s3_bucket.dev_ops.arn}/*", guard[0])

    def test_the_candidate_record_lives_in_the_ops_bucket(self):
        self.assertRegex(source("candidate.tf"), r'candidate_record_key\s*=\s*"gate/candidate\.json"')
        dev_bot = block(source("dev_worker.tf"), 'resource "aws_iam_role_policy" "dev_bot"')
        record = [s for s in statements(dev_bot) if "local.candidate_record_key" in s]
        self.assertEqual(len(record), 1)
        self.assertIn("aws_s3_bucket.dev_ops.arn", record[0])
        self.assertNotIn("dev_worker_state", record[0])

    def test_only_image_candidate_writes_the_record_and_pushes_to_the_protected_repository(self):
        writers, pushers = [], []
        for name, text in all_tf().items():
            for match in re.finditer(r'resource "aws_iam_role_policy" "(\w+)"', text):
                for statement in statements(block(text, match.group(0))):
                    if re.search(r'Effect\s*=\s*"Deny"', statement):
                        continue
                    if "local.candidate_record_key" in statement and "s3:PutObject" in statement:
                        writers.append(match.group(1))
                    if "aws_ecr_repository.dev_worker_candidate[0].arn" in statement and "ecr:PutImage" in statement:
                        pushers.append(match.group(1))
        self.assertEqual(sorted(set(writers)), ["dev_bot", "image_candidate"])
        self.assertEqual(pushers, ["image_candidate"])

    def test_image_build_cannot_push_to_the_protected_repository(self):
        policy = block(source("dev_worker_ops.tf"), 'resource "aws_iam_role_policy" "image_build"')
        self.assertNotIn("dev_worker_candidate", policy)
        self.assertNotIn("aws_ecr_repository.dev_worker.arn", policy)

    def test_the_candidate_task_definition_runs_the_protected_repository(self):
        task = block(source("candidate.tf"), 'resource "aws_ecs_task_definition" "dev_worker_candidate"')
        self.assertIn("aws_ecr_repository.dev_worker_candidate[0].repository_url", task)
        self.assertNotIn("image_candidates", task)

    def test_the_feature_exists_only_where_the_worker_is_built_here(self):
        # Every resource of the candidate test path has the same count (modules/stack/tests/gate_boundary.tftest.hcl
        # plans both states)
        self.assertRegex(source("candidate.tf"), r'worker_built_here\s*=\s*var\.template_repository == ""')
        for file, header in (
            ("candidate.tf", 'resource "aws_ecr_repository" "dev_worker_candidate"'),
            ("candidate.tf", 'resource "aws_ecr_lifecycle_policy" "dev_worker_candidate"'),
            ("candidate.tf", 'resource "aws_ecr_repository_policy" "dev_worker_candidate_lambda"'),
            ("candidate.tf", 'resource "aws_ecs_task_definition" "dev_worker_candidate"'),
            ("candidate.tf", 'resource "aws_sqs_queue" "fast_lane_candidate_inbox"'),
            ("candidate.tf", 'resource "aws_cloudwatch_log_group" "fast_lane_candidate"'),
            ("candidate.tf", 'resource "aws_lambda_function" "fast_lane_candidate"'),
            ("candidate.tf", 'resource "aws_lambda_function_event_invoke_config" "fast_lane_candidate"'),
            ("candidate.tf", 'resource "aws_iam_role" "image_candidate"'),
            ("candidate.tf", 'resource "aws_iam_role_policy" "image_candidate"'),
            ("candidate.tf", 'resource "aws_codebuild_project" "image_candidate"'),
            ("dev_worker_ops.tf", 'resource "aws_ecr_repository" "image_candidates"'),
            ("dev_worker_ops.tf", 'resource "aws_ecr_lifecycle_policy" "image_candidates"'),
            ("dev_worker_ops.tf", 'resource "aws_iam_role" "image_build"'),
            ("dev_worker_ops.tf", 'resource "aws_iam_role_policy" "image_build"'),
            ("dev_worker_ops.tf", 'resource "aws_codebuild_project" "image_build"'),
        ):
            with self.subTest(resource=header):
                self.assertIn("count = local.worker_built_here ? 1 : 0", block(source(file), header))

    def test_dev_bot_has_no_rights_on_the_candidates_repository(self):
        policy = block(source("dev_worker.tf"), 'resource "aws_iam_role_policy" "dev_bot"')
        self.assertNotIn("image_candidates", policy)
        self.assertNotIn("UpdateFunctionCode", policy)

    def test_the_gate_addresses_cover_the_executor_and_the_protected_repository(self):
        addresses = block(source("dev_worker_ops.tf"), "gate_addresses = [")
        for address in (
            "aws_iam_role.image_candidate",
            "aws_iam_role_policy.image_candidate",
            "aws_codebuild_project.image_candidate",
            "aws_ecr_repository.dev_worker_candidate",
            "aws_ecr_lifecycle_policy.dev_worker_candidate",
            "aws_ecr_repository_policy.dev_worker_candidate_lambda",
        ):
            self.assertIn(f'"{address}"', addresses)
        # The boundary's iam:PassRole deny covers image-candidate's role through the image- prefix (every image-… role
        # belongs to the gate)
        text = source("dev_worker_ops.tf")
        start = text.index("gate_pass_role_arns = concat(")
        pass_roles = text[start : text.index("\n  )\n", start)]
        self.assertIn('"image-"', pass_roles)
        self.assertIn("arn:aws:iam::*:role/${local.name_prefix}-${prefix}*", pass_roles)


if __name__ == "__main__":
    unittest.main()
