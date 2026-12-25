#!/usr/bin/env bash
# Refuses a word that is no maestro command, then performs a stub concert of hello.ts in empty temp XDG folders, then runs maestro with the given arguments in the current folder.
# A leading --in <dir> keeps the folders in <dir>, and a later call there performs nothing first.
set -euo pipefail

root=$(realpath "$(dirname "$(realpath "$0")")/..")
maestro="$root/packages/cli/src/maestro.ts"
dir=
if [ "${1:-}" = --in ]; then
  if [ -z "${2:-}" ]; then
    printf 'maestro-stub: --in needs a directory, as in --in /tmp/stub.\n' >&2
    exit 2
  fi
  dir=$2
  shift 2
fi
if [ "$#" -gt 0 ] && [[ "$1" != -* ]] && ! bun "$maestro" help "$1" >/dev/null 2>&1; then
  printf "maestro-stub: '%s' is not a maestro command.\n" "$1" >&2
  printf 'For code in scripts/, .maestro/ or a pack, add a case to the nearest *.test.ts and run: just test <file>\n' >&2
  exit 2
fi
if [ -n "$dir" ]; then
  mkdir -p -- "$dir"
  work=$(realpath -- "$dir")
else
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
fi
export XDG_DATA_HOME="$work/data" XDG_CONFIG_HOME="$work/config"
# Written only after the stub concert succeeds, so a failed setup runs again.
ready="$work/.maestro-stub-ready"
if [ ! -e "$ready" ]; then
  mkdir -p "$work/data" "$work/config/maestro/presets" "$work/fixtures"
  cp "$root/.maestro/presets/stub.yaml" "$work/config/maestro/presets/"
  bun "$root/scripts/pack.ts" "$root/packs/classics" "$work/classics" >/dev/null
  printf 'packs: [%s]\n' "$work/classics" > "$work/config/maestro/config.yaml"
  cp -r "$root/packages/cli/src/fixtures/hello.ts" "$root/packages/cli/src/fixtures/demo" "$work/fixtures/"
  (cd "$work/fixtures" && bun "$maestro" perform hello.ts --preset stub >/dev/null)
  touch "$ready"
fi
bun "$maestro" "$@"
