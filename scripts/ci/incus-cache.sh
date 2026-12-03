#!/usr/bin/env bash
# Run immediately after checkout, before toolchain/setup actions.
set -euo pipefail
test -n "${CI_CACHE_ROOT:-}"
test -n "${GITHUB_ENV:-}"
scope=$(printf '%s' "$GITHUB_REPOSITORY/$GITHUB_WORKFLOW/$GITHUB_JOB" | sha256sum | cut -c1-20)
# PRs and main share one scope: each runner slot runs one job at a time, so its
# cache directory is never used concurrently, and fork PRs never reach these
# runners. Outputs stay correct because every cache below is keyed by inputs.
docker_scope=$CI_SLOT
cache="$CI_CACHE_ROOT/$scope"
mkdir -p "$cache"
touch "$cache"
attach() {
  local source=$1 destination=$2
  mkdir -p "$source" "$(dirname "$destination")"
  if [ -e "$destination" ] || [ -L "$destination" ]; then
    echo "Refusing to replace existing cache path: $destination" >&2
    exit 1
  fi
  ln -s "$source" "$destination"
}
if [ "${1:-raw}" != docker ]; then
attach "$cache/target" target
mkdir -p "$cache/cargo" "$cache/rustup" "$cache/xdg"
{
  echo "CARGO_HOME=$cache/cargo"
  echo "RUSTUP_HOME=$cache/rustup"
  echo "XDG_CACHE_HOME=$cache/xdg"
} >> "$GITHUB_ENV"
echo "$cache/cargo/bin" >> "$GITHUB_PATH"
if [ "${1:-raw}" = wasm ]; then
  # Toolchain/C caches are exact-input namespaces: a new SDK/patch/lockfile or
  # software source cannot accidentally reuse a stale vendor/sysroot directory.
  digest=$(bash scripts/ci/wasm-inputs-digest.sh)
  wasm="$cache/wasm-$digest"
  for dir in target vendor .cargo c/vendor c/libs c/.cache c/build c/sysroot; do
    attach "$wasm/$dir" "toolchain/$dir"
  done
  # patch-std mutates rust-src; never share its installed toolchain with a
  # different input digest, job type, repository or concurrent runner slot.
  mkdir -p "$wasm/rustup"
  echo "RUSTUP_HOME=$wasm/rustup" >> "$GITHUB_ENV"
fi
fi
# Slots on one VM share /tmp under different Unix users, so a fixed /tmp name created by another
# slot is not writable. Each slot runs one job at a time, so it owns and empties its own directory.
# /tmp/<slot> keeps Unix socket paths short; a directory under RUNNER_TEMP can exceed their limit.
job_tmp="/tmp/$CI_SLOT"
rm -rf "$job_tmp"
mkdir -m 700 "$job_tmp"
echo "TMPDIR=$job_tmp" >> "$GITHUB_ENV"
# pnpm deploy resolves a fixture target outside the workspace from the wrong directory, which from
# this checkout under root-owned /srv/ci means /srv/ci/tmp. A root inside the checkout stays writable.
echo "AGENTOS_FLAT_FIXTURE_CACHE_ROOT=$GITHUB_WORKSPACE/node_modules/.cache/agentos-flat-fixtures" >> "$GITHUB_ENV"
# Docker authentication and builder metadata are per job. The remote driver
# owns no daemon: removing this client never deletes the worker's build cache.
docker_config="$RUNNER_TEMP/incus-docker-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
mkdir -p "$docker_config"
export DOCKER_CONFIG="$docker_config"
docker buildx inspect incus >/dev/null 2>&1 ||\
  docker buildx create --name incus --driver remote "$CI_BUILDKIT_ENDPOINT"
{
  echo "npm_config_store_dir=$cache/pnpm-store"
  echo "DOCKER_CONFIG=$DOCKER_CONFIG"
  echo 'BUILDX_BUILDER=incus'
  echo "CI_CACHE_SCOPE=$docker_scope"
  echo "CI_SLOT=$CI_SLOT"
  echo "CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-2}"
} >> "$GITHUB_ENV"
