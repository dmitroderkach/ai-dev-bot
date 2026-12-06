#!/usr/bin/env bash
# CodeBuild tf-apply (modules/stack/dev_worker_ops.tf): applies the plan of a tf-plan run the owner approved (bundle
# unpacked to /tmp/repo/$TERRAFORM_DIR by the buildspec) and reports the result to the owner's chat.
set -euo pipefail
cd "/tmp/repo/$TERRAFORM_DIR"
# A module outside the root configuration came in .gate-module (plan.sh): back to MODULE_DIR, where the plan saw it
if [ -d .gate-module ]; then
  mkdir -p "$(dirname "$MODULE_DIR")"
  rm -rf "$MODULE_DIR"
  mv .gate-module "$MODULE_DIR"
fi
terraform init -input=false -no-color
# The module of the bundle is checked again (as tf-plan did) before the apply
bash /tmp/gate/module-on-main.sh "$MODULE_DIR"

set +e
terraform apply -input=false -no-color tfplan 2>&1 | tee apply.txt
code=${PIPESTATUS[0]}
set -e
python3 /tmp/gate/report.py apply "$code" apply.txt
exit "$code"
