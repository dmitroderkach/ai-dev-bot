#!/usr/bin/env bash
# The owner's side projects (docs/DEV_WORKER.md, "Side projects"): folders of ~/projects kept in the state bucket. The
# worker saves the changes of every folder itself (`project sync --json` after each of its saves); a new folder becomes a
# draft for 7 days.
#
#   project list                       every project: draft / kept / deleted, size, whether it is open here
#   project open <name>                download it into ~/projects/<name>
#   project sync                       save the changes now (the worker does it after every answer)
#   project close <name> [--discard]   save it and remove its folder here
#   project keep <name>                a draft for good (needs a PROJECT.md): only when the owner says so
#   project delete <name>              restorable for 30 days: only when the owner says so
#   project restore <name>             bring a deleted one back
set -euo pipefail

CLI="${PROJECT_CLI:-/opt/dev-worker/dist/cli/project.js}"
[[ -f "${CLI}" ]] || CLI="$(dirname "$(readlink -f "$0")")/dist/cli/project.js"
STATE="${PROJECTS_DIR:-${HOME}/projects}/.state"
# One at a time: a sync, an open and a close never overlap. A long upload of the worker is waited for. The lock is held by
# the AWS CLI too (LOCK_FD, src/clients/aws/LocalAwsCli.ts): a killed command's upload ends before the next one starts.
mkdir -p "${STATE}"
exec 9>"${STATE}/lock"
flock --wait 900 9 || {
  echo "project: another project command has been running for 15 minutes: try again later" >&2
  exit 1
}
LOCK_FD=9 exec node "${CLI}" "$@"
