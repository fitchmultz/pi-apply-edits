#!/usr/bin/env bash
set -euo pipefail

shellcheck_bin="$(command -v shellcheck)"
"$shellcheck_bin" --version >/dev/null
"$shellcheck_bin" -x "$0" scripts/check-size.sh
command -v jq >/dev/null

version=.github/workflows/npm-version.yml
yq -e '.concurrency.queue == "max"' "$version" >/dev/null
# Approved narrow path-scoped exception (rhysd/actionlint#657): actionlint does
# not yet recognize concurrency.queue: max, verified via yq above for this file only.
actionlint -shellcheck "$shellcheck_bin" \
  -ignore 'unexpected key "queue" for "concurrency" section' "$version"

shopt -s nullglob dotglob
all_workflows=(.github/workflows/*.{yml,yaml})
strict=()
for file in "${all_workflows[@]}"; do
  if [[ $file != "$version" ]]; then
    strict+=("$file")
  fi
done
(( ${#strict[@]} > 0 ))
actionlint -shellcheck "$shellcheck_bin" "${strict[@]}"

yq_version="$(yq --version 2>&1)"
yaml_to_json() {
  if [[ $yq_version == *mikefarah* ]]; then
    yq -o=json . "$1"
  else
    yq . "$1"
  fi
}

# Enforce 40-char lowercase hex commit SHA pinning for all third-party actions
# and @sha256 digest pinning for container/service images via parsed YAML AST.
# Local workflows (./.github/workflows/...) are permitted. Waiver
# W-CI-FIRST-PARTY-MAIN allows @main only for first-party reusable workflow jobs.
bad=0
for file in "${all_workflows[@]}"; do
  json="$(yaml_to_json "$file")"
  uses_list="$(jq -r '
    .jobs[] | (
      (.uses? | strings | ["job", .]),
      (.steps[]? | .uses? | strings | ["step", .])
    ) | @tsv
  ' <<< "$json")"
  while IFS=$'\t' read -r kind val; do
    [[ -n $val ]] || continue
    if [[ $val =~ ^\./\.github/workflows/[^[:space:]]+$ ]]; then
      continue
    fi
    if [[ $val =~ ^[^[:space:]@]+@[0-9a-f]{40}$ ]]; then
      continue
    fi
    if [[ $kind == job && $val =~ ^fitchmultz/\.github/\.github/workflows/[^/@[:space:]]+\.ya?ml@main$ ]]; then
      continue
    fi
    printf '%s: unpinned uses: %s (expected 40-char lowercase hex commit SHA)\n' "$file" "$val" >&2
    bad=1
  done <<< "$uses_list"

  img_list="$(
    printf '%s\n' "$json" | jq -r '
      .. | objects | (
        (.container? | strings),
        (.container? | objects | .image? | strings),
        (.services? | objects | .[]? | objects | .image? | strings)
      )
    '
  )"
  while IFS= read -r img; do
    [[ -n $img ]] || continue
    if [[ $img =~ @sha256:[0-9a-f]{64}$ ]]; then
      continue
    fi
    printf '%s: unpinned container image: %s (expected @sha256:<64-hex> digest)\n' "$file" "$img" >&2
    bad=1
  done <<< "$img_list"
done
exit "$bad"
