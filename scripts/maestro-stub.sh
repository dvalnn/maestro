#!/usr/bin/env bash
# Performs a stub concert of hello.ts in empty temp XDG folders, then runs maestro with the given arguments in the current folder.
set -euo pipefail

root=$(realpath "$(dirname "$(realpath "$0")")/..")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/data" "$work/config/maestro/presets" "$work/fixtures"
export XDG_DATA_HOME="$work/data" XDG_CONFIG_HOME="$work/config"
cp "$root/.maestro/presets/stub.yaml" "$work/config/maestro/presets/"
bun "$root/scripts/pack.ts" "$root/packs/classics" >/dev/null
printf 'packs: [%s]\n' "$root/packs/classics/dist" > "$work/config/maestro/config.yaml"
cp -r "$root/packages/cli/src/fixtures/hello.ts" "$root/packages/cli/src/fixtures/demo" "$work/fixtures/"
(cd "$work/fixtures" && bun "$root/packages/cli/src/maestro.ts" perform hello.ts --preset stub >/dev/null)
bun "$root/packages/cli/src/maestro.ts" "$@"
