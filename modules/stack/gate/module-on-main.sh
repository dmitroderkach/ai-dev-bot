#!/usr/bin/env bash
# CodeBuild tf-plan / tf-apply (modules/stack/dev_worker_ops.tf): the stack module the gate is about to run code from
# ($1: MODULE_DIR, relative to the root configuration, the working directory) must be a commit on its repository's
# main. A project pins the template's module by a tag (git::…//modules/stack?ref=vX.Y.Z or vX.Y.Z-rc.N): pre-release
# tags may be created by more than the gate, and any tag could be moved after the checks, so the commit terraform init
# fetched is checked, whatever the tag says. Main only takes reviewed commits (the template's rulesets). A module that
# is part of the root configuration's repository (a local source, e.g. the template's own stack) is that repository's
# main already. Fails closed: no answer from the repository is no build.
set -euo pipefail

module_dir="$1"
fail() {
  echo "module $module_dir: $1: not running anything from it" >&2
  exit 1
}

module="$(cd "$module_dir" && pwd -P)" || fail "missing"
root="$(pwd -P)"
case "$module/" in
  "$root/.terraform/modules/"*) ;;
  *)
    echo "module $module_dir: part of this repository (no pin to check)"
    exit 0
    ;;
esac

# terraform init keeps the clone's .git next to the module (the bundle of tf-plan carries it to tf-apply); never the
# repository around the root configuration (a module without its own .git would find the project's)
top="$(git -C "$module" rev-parse --show-toplevel 2>/dev/null)" || fail "not a git checkout"
case "$(cd "$top" && pwd -P)/" in
  "$root/.terraform/modules/"?*/) ;;
  *) fail "not a git checkout of its own" ;;
esac
sha="$(git -C "$module" rev-parse --verify --quiet 'HEAD^{commit}')" || fail "not a git checkout"
origin="$(git -C "$module" remote get-url origin)" || fail "no origin"
# The branch by its full name: a tag named main must never stand in for it
git -C "$module" fetch --quiet --no-tags origin "+refs/heads/main:refs/gate/main" || fail "cannot fetch main of $origin"
git -C "$module" merge-base --is-ancestor "$sha" refs/gate/main || fail "commit $sha is not on main of $origin"
echo "module $module_dir: $sha is on main of $origin"
