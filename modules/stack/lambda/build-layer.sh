#!/usr/bin/env bash
# Builds the Python dependencies layer of the Lambdas (lambda/layer/python, zipped by Terraform:
# data.archive_file.lambda_deps_layer in main.tf). Run by tf-plan (gate/plan.sh), template-apply, the owner's local
# apply, the dev worker and CI.
#
# The same files on every host, whatever Python and pip it has: build_layer.py (stdlib only, any Python 3.9+, run
# isolated) takes exactly the wheels of requirements.lock (one per pin of requirements.txt, for Lambda's python3.12 on
# x86_64), checks each against its pinned sha256 and extracts it as stored. No pip: an installer adds files of its own
# (console scripts with the host's interpreter in the shebang, install records), which made the layer's hash depend on
# the host. It prints the layer's tree digest and fails unless it is the committed layer.sha256, so Terraform gets the
# same layer zip (and source_code_hash) on CodeBuild, the dev worker and a laptop.
#
# After changing requirements.txt: `python3 modules/stack/lambda/build_layer.py lock` rewrites requirements.lock and
# layer.sha256; commit them with it.
set -euo pipefail
exec python3 -I "$(dirname "$0")/build_layer.py" build
