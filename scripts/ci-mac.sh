#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

usage() {
  printf 'Usage: %s <official-declared[.<sha256>]|official-latest[.<x.y.z>[.<sha256>]]>\n' "$0" >&2
}

if [[ $# -ne 1 ]]; then
  usage
  exit 1
fi

suite="$1"
rebuild_addon=0
target=''
expected_sha256=''
semver_re='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
sha256_re='^[0-9a-f]{64}$'

case "$suite" in
  official-declared)
    target="$(node -p 'require("./package.json").devDependencies["@earendil-works/pi-coding-agent"]')"
    rebuild_addon=1
    ;;
  official-declared.*)
    expected_sha256="${suite#official-declared.}"
    if [[ ! "$expected_sha256" =~ $sha256_re ]]; then
      printf 'Invalid official-declared installer SHA-256 suffix: %s\n' "$expected_sha256" >&2
      exit 1
    fi
    target="$(node -p 'require("./package.json").devDependencies["@earendil-works/pi-coding-agent"]')"
    rebuild_addon=1
    ;;
  official-latest)
    target='latest'
    ;;
  official-latest.*)
    suffix="${suite#official-latest.}"
    if [[ "$suffix" =~ $semver_re ]]; then
      target="$suffix"
    else
      maybe_sha="${suffix##*.}"
      maybe_ver="${suffix%.*}"
      if [[ "$maybe_ver" != "$suffix" && "$maybe_ver" =~ $semver_re && "$maybe_sha" =~ $sha256_re ]]; then
        target="$maybe_ver"
        expected_sha256="$maybe_sha"
      else
        printf 'Invalid official-latest suite suffix: %s\n' "$suffix" >&2
        exit 1
      fi
    fi
    ;;
  *)
    printf 'Unknown macOS CI suite: %s\n' "$suite" >&2
    usage
    exit 1
    ;;
esac

if [[ "$(uname -s)" != 'Darwin' || "$(uname -m)" != 'arm64' ]]; then
  printf 'scripts/ci-mac.sh requires Apple Silicon macOS (got %s/%s)\n' "$(uname -s)" "$(uname -m)" >&2
  exit 1
fi

repo_root="$(pwd -P)"
if [[ ! -f "$repo_root/package.json" ]]; then
  printf 'Expected package.json in %s\n' "$repo_root" >&2
  exit 1
fi

root="$(mktemp -d /tmp/pae-mac.XXXXXX)"
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n "${root:-}" && -d "$root" ]]; then
    chmod -R u+rwX -- "$root" 2>/dev/null || true
    rm -rf -- "$root"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# macOS /tmp can inherit wheel; permission fixtures need the executing user's primary group.
chown "$(id -u):$(id -g)" "$root"
root="$(cd "$root" && pwd -P)"

export GIT_TERMINAL_PROMPT=0
if [[ -z "${GH_TOKEN:-}" ]]; then
  unset GH_TOKEN
fi
if [[ -n "${HTTP_PROXY:-}${HTTPS_PROXY:-}${http_proxy:-}${https_proxy:-}" ]]; then
  export NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}"
fi

pm="$(node -p 'require("./package.json").packageManager || ""')"
if [[ "$pm" == npm@* ]]; then
  expected_npm="${pm#npm@}"
  current_npm="$(npm --version)"
  if [[ "$current_npm" != "$expected_npm" ]]; then
    pm_prefix="$root/pm"
    pm_cache="$root/pm-cache"
    mkdir -p "$pm_prefix" "$pm_cache"
    : > "$root/pm-user.npmrc"
    : > "$root/pm-global.npmrc"
    npm_config_registry=https://registry.npmjs.org \
      npm_config_cache="$pm_cache" \
      npm_config_userconfig="$root/pm-user.npmrc" \
      npm_config_globalconfig="$root/pm-global.npmrc" \
      NPM_CONFIG_IGNORE_SCRIPTS=true \
      npm install --prefix "$pm_prefix" --no-save --no-package-lock \
        --ignore-scripts --no-audit --no-fund "$pm"
    export PATH="$pm_prefix/node_modules/.bin:$PATH"
    actual_npm="$(npm --version)"
    if [[ "$actual_npm" != "$expected_npm" ]]; then
      printf 'Expected npm %s, got %s\n' "$expected_npm" "$actual_npm" >&2
      exit 1
    fi
  fi
fi

automation_ref="$(node -e '
  const fs = require("node:fs");
  const text = fs.readFileSync(process.argv[1], "utf8");
  const match = text.match(/fitchmultz\/\.github\/\.github\/workflows\/resolve-hosts\.yml@([0-9a-f]{40})\b/);
  if (!match) {
    console.error("Missing pinned resolve-hosts.yml SHA in " + process.argv[1]);
    process.exit(1);
  }
  console.log(match[1]);
' "$repo_root/.github/workflows/pi-compatibility.yml")"

automation_dir="$root/automation"
mkdir -p "$automation_dir"
git -C "$automation_dir" init --quiet
git -C "$automation_dir" remote add origin https://github.com/fitchmultz/.github.git
git -C "$automation_dir" fetch --quiet --depth 1 origin "$automation_ref"
git -C "$automation_dir" checkout --quiet --detach FETCH_HEAD

installer_cache="$root/official-installer.json"
cache_args=(
  --automation "$automation_dir"
  --official-version "$target"
  --output "$installer_cache"
)
if [[ -n "$expected_sha256" ]]; then
  cache_args+=(--expected-sha256 "$expected_sha256")
fi

resolved_installer="$(node "$repo_root/scripts/ci-mac-installer-cache.ts" "${cache_args[@]}")"
IFS=$'\t' read -r resolved_version installer_sha256 <<< "$resolved_installer"

PI_OFFICIAL_INSTALLER_CACHE="$installer_cache" \
  PI_OFFICIAL_INSTALLER_SHA256="$installer_sha256" \
  GITHUB_STEP_SUMMARY='' \
  node "$automation_dir/scripts/qualify.mjs" \
    --repo pi-apply-edits \
    --runtime-only \
    --source "$repo_root" \
    --host official \
    --target "$resolved_version" \
    --output "$root/qualification"

if [[ "$rebuild_addon" -eq 1 ]]; then
  (
    cd "$repo_root"
    npm run build:macos -- --out "$root/darwin-arm64.node"
    fixture="$root/addon-test"
    mkdir -p "$fixture"
    git archive HEAD | tar -x -C "$fixture"
    mv "$root/darwin-arm64.node" "$fixture/native/darwin-arm64.node"
    node --test "$fixture/test/macos-acl.test.ts"
  )
fi
