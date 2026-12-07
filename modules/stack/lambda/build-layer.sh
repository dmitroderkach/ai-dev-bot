#!/usr/bin/env bash
# Builds the Python dependencies layer of the Lambdas (lambda/layer/python, zipped by Terraform:
# data.archive_file.lambda_deps_layer in main.tf). Run by tf-plan (gate/plan.sh), template-apply, the owner's local
# apply and the dev worker.
#
# The same files on every host, whatever Python and pip it has: pip only downloads the wheel files requirements.txt
# pins by sha256 (one file per package, for Lambda's python3.12 on x86_64), and each wheel is extracted as stored.
# Nothing is installed, so nothing host-dependent is written (an install adds console scripts with the host's
# interpreter in the shebang and install records that vary with pip's version, which made the layer's hash differ
# between a laptop and CodeBuild).
set -euo pipefail
cd "$(dirname "$0")"
wheels=$(mktemp -d)
trap 'rm -rf "$wheels"' EXIT
python3 -m pip download --quiet --disable-pip-version-check --no-cache-dir --no-deps --only-binary=:all: \
  --require-hashes \
  --platform manylinux_2_34_x86_64 --platform manylinux_2_28_x86_64 --platform manylinux2014_x86_64 \
  --python-version 3.12 --implementation cp \
  --dest "$wheels" -r requirements.txt
rm -rf layer/python
mkdir -p layer/python
touch layer/python/.gitkeep
for wheel in "$wheels"/*.whl; do
  python3 -I -m zipfile -e "$wheel" layer/python
done
# A wheel's .data directory would need installing (scripts, headers): none of the pinned ones has one
if compgen -G 'layer/python/*.data' >/dev/null; then
  echo "build-layer.sh: a wheel has a .data directory; extracting it as stored is not enough" >&2
  exit 1
fi
