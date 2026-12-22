#!/usr/bin/env bash
# Refuses a first word that is no maestro command, then performs a stub concert of hello.ts in empty temp XDG folders, then runs maestro with the given arguments in the current folder.
set -euo pipefail

root=$(realpath "$(dirname "$(realpath "$0")")/..")
maestro="$root/packages/cli/src/maestro.ts"
if [ "$#" -gt 0 ] && [[ "$1" != -* ]] && ! bun "$maestro" help "$1" >/dev/null 2>&1; then
  printf "maestro-stub: '%s' is not a maestro command.\n" "$1" >&2
  printf 'For code in scripts/, .maestro/ or a pack, add a case to the nearest *.test.ts and run: just test <file>\n' >&2
  exit 2
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/data" "$work/config/maestro/presets" "$work/fixtures"
export XDG_DATA_HOME="$work/data" XDG_CONFIG_HOME="$work/config"
cp "$root/.maestro/presets/stub.yaml" "$work/config/maestro/presets/"
bun "$root/scripts/pack.ts" "$root/packs/classics" "$work/classics" >/dev/null
printf 'packs: [%s]\n' "$work/classics" > "$work/config/maestro/config.yaml"
cp -r "$root/packages/cli/src/fixtures/hello.ts" "$root/packages/cli/src/fixtures/demo" "$work/fixtures/"
(cd "$work/fixtures" && bun "$maestro" perform hello.ts --preset stub >/dev/null)
bun "$maestro" "$@"
