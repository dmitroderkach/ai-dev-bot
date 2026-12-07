#!/usr/bin/env bash
# The files of an agent run (.github/workflows/agent-run.yml; docs/ONCALL.md, "Agent runs in a project"). Run from the
# root of the project's checkout.
#
#   place <downloaded dir>
#     The project's artifacts the agent reads (ARTIFACTS: one per line, `name` into oncall/ or `name=path` into
#     oncall/<path>) from the run's artifacts downloaded into <downloaded dir>/<name>/. A missing artifact is a warning,
#     not a failure: without its oncall/decision the run reports anyway ("the project's checks left no decision").
#   stage <out dir>
#     The public artifact `oncall`, laid out from its root as both lanes read it (report.txt, message.txt at the top):
#     report.txt, message.txt, reasons.txt, failure.txt and the project's PUBLIC_FILES (one path under oncall/ per
#     line). Never the agent's transcript, which stays in the private state bucket.
#
# Paths are relative and stay inside oncall/ (no absolute path, no `..`); the name `oncall` is the template's artifact.
set -euo pipefail

fail() {
  echo "agent-run-files: $1" >&2
  exit 1
}

# A relative path inside oncall/ (empty: oncall/ itself)
check_path() {
  local path=$1
  [[ $path != /* ]] || fail "not a relative path: $path"
  [[ /$path/ != */../* ]] || fail "a path with ..: $path"
}

# The non-empty lines of a list input, trimmed
lines() {
  printf '%s\n' "$1" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' | grep -v '^$' || true
}

place() {
  local downloaded=$1 line name path
  mkdir -p oncall
  while IFS= read -r line; do
    name=${line%%=*}
    path=
    [[ $line == *=* ]] && path=${line#*=}
    [[ $name =~ ^[A-Za-z0-9._-]+$ ]] || fail "not an artifact name: $name"
    [[ $name != oncall ]] || fail "the artifact name oncall is the agent run's own"
    check_path "$path"
    if [[ ! -d $downloaded/$name ]]; then
      echo "::warning::agent run: the artifact $name is not in this run"
      continue
    fi
    mkdir -p "oncall/$path"
    cp -a "$downloaded/$name/." "oncall/$path/"
    echo "agent-run-files: $name -> oncall/$path"
  done < <(lines "${ARTIFACTS:-}")
}

stage() {
  local out=$1 file
  rm -rf "$out"
  mkdir -p "$out"
  while IFS= read -r file; do
    check_path "$file"
    [[ $file != claude-transcript.jsonl ]] || fail "the agent's transcript is never public"
    if [[ -f oncall/$file ]]; then
      mkdir -p "$out/$(dirname "$file")"
      cp "oncall/$file" "$out/$file"
    fi
  done < <(printf '%s\n' report.txt message.txt reasons.txt failure.txt && lines "${PUBLIC_FILES:-}")
}

case "${1:-}" in
  place) place "${2:?usage: agent-run-files.sh place <downloaded dir>}" ;;
  stage) stage "${2:?usage: agent-run-files.sh stage <out dir>}" ;;
  *) fail "usage: agent-run-files.sh place <downloaded dir> | stage <out dir>" ;;
esac
