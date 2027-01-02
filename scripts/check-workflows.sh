#!/usr/bin/env bash
set -euo pipefail

shellcheck_bin="$(command -v shellcheck)"
"$shellcheck_bin" --version >/dev/null
"$shellcheck_bin" -x "$0" scripts/check-size.sh scripts/ci-mac.sh
command -v jq >/dev/null

version=.github/workflows/npm-version.yml
if ! yq -e '.concurrency | (.queue == "max") and ((.["cancel-in-progress"] // false) == false)' "$version" >/dev/null; then
  printf '%s: expected concurrency.queue: max without cancel-in-progress\n' "$version" >&2
  exit 1
fi
# Remove this file-specific exception once actionlint handles concurrency.queue (rhysd/actionlint#657).
actionlint -shellcheck "$shellcheck_bin" \
  -ignore '^unexpected key "queue" for "concurrency" section\. expected one of "cancel-in-progress", "group"$' \
  "$version"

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

# GitHub ignores case in input names and repository identity, not paths or revisions.
automation_pins() {
  jq -r '
    def parameters: (.with // {}) | with_entries(.key |= ascii_downcase);
    def resolved: test("^\\$\\{\\{\\s*needs\\.(hosts|plan)\\.outputs\\.automation-ref\\s*\\}\\}$");
    def shared: test("^(?i:fitchmultz/\\.github)/\\.github/workflows/(npm-release-[^/@]+|resolve-hosts|macos-run|macos-worker)\\.ya?ml@");
    .jobs[] | (
      (.uses? | strings | select(shared) | split("@")[-1]),
      (select(.uses? | strings | shared or startswith("./")) |
        parameters["automation-ref"]? | strings | select(. != "" and
          (resolved or test("^\\$\\{\\{\\s*inputs\\.automation-ref\\s*\\}\\}$") | not))),
      (.steps[]? | select(.uses? | strings | test("^actions/checkout@"; "i")) |
        parameters | select((.repository // "" | gsub("^\\s+|\\s+$"; "") | ascii_downcase) == "fitchmultz/.github") |
        .ref // "" | select(resolved | not))
    ) | if test("^[0-9a-f]{40}\\z") then . else error("unresolved automation ref: \(.)") end
  '
}

# Mixed-case calls, local inputs, and checkout inputs must retain their original pins.
printf -v first '%040d' 1
printf -v second '%040d' 2
probe="$(automation_pins <<EOF
{"jobs":{
  "bump":{"uses":"FitchMultz/.GitHub/.github/workflows/npm-release-bump.yml@$first"},
  "checks":{"uses":"./.github/workflows/pi-compatibility.yml","with":{"AUTOMATION-REF":"$first"}},
  "build":{"steps":[{"uses":"actions/checkout@$first","with":{"Repository":"  FitchMultz/.GitHub  ","Ref":"$second"}}]}
}}
EOF
)"
[[ $probe == "$first"$'\n'"$first"$'\n'"$second" ]]

# External actions and reusable workflows require full commit SHAs, and
# container and service images require digests. Relative workflows use the caller commit.
bad=0
automation_ref=''
for file in "${all_workflows[@]}"; do
  json="$(yaml_to_json "$file")"
  pins="$(automation_pins <<< "$json")"
  while IFS= read -r ref; do
    [[ -n $ref ]] || continue
    if [[ -z $automation_ref ]]; then
      automation_ref="$ref"
    elif [[ $ref != "$automation_ref" ]]; then
      printf '%s: inconsistent automation pin: %s (expected %s)\n' "$file" "$ref" "$automation_ref" >&2
      bad=1
    fi
  done <<< "$pins"

  uses_list="$(jq -r '.jobs[] | (.uses?, .steps[]?.uses?) | strings | [.] | @tsv' <<< "$json")"
  while IFS= read -r val; do
    [[ -n $val ]] || continue
    if [[ $val =~ ^\./\.github/workflows/[^[:space:]]+$ ]]; then
      continue
    fi
    if [[ $val =~ ^[^[:space:]@]+@[0-9a-f]{40}$ ]]; then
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
