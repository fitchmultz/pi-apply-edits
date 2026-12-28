#!/usr/bin/env bash
set -euo pipefail

shellcheck_bin="$(command -v shellcheck)"
"$shellcheck_bin" --version >/dev/null
"$shellcheck_bin" "$0"

version=.github/workflows/npm-version.yml
yq -e '.concurrency.queue == "max"' "$version" >/dev/null
actionlint -shellcheck "$shellcheck_bin" \
  -ignore 'unexpected key "queue" for "concurrency" section' "$version"

shopt -s nullglob dotglob
strict=()
for file in .github/workflows/*.{yml,yaml}; do
  if [[ $file != "$version" ]]; then
    strict+=("$file")
  fi
done
(( ${#strict[@]} > 0 ))
actionlint -shellcheck "$shellcheck_bin" "${strict[@]}"
