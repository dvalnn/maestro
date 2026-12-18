#!/usr/bin/env bash
# Builds the release artifacts into dist/ from the repository root and smoke-tests them.
set -euo pipefail

build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
rm -rf dist
mkdir dist
bun build --target=bun --format=esm packages/cli/src/embedded-sdk.ts --outfile "$build/embedded-sdk.js"
bun build --target=bun --format=esm --external '@maestro/sdk*' packages/host-repo-sdk/src/index.ts \
  --outfile "$build/embedded-host-repo-sdk.js"
bun build --target=bun --format=esm packages/host-repo-sdk/src/yaml.ts --outfile "$build/embedded-host-repo-sdk-yaml.js"
bun build --compile --target=bun-linux-x64 --no-compile-autoload-dotenv --no-compile-autoload-bunfig --sourcemap \
  --asset "$build/embedded-sdk.js" --asset "$build/embedded-host-repo-sdk.js" --asset "$build/embedded-host-repo-sdk-yaml.js" \
  packages/cli/src/maestro.ts --outfile "$build/maestro"
gzip -9 -n -c "$build/maestro" > dist/maestro-linux-x64.gz
for package in packages/ir packages/sdk packages/host-repo-sdk packs/classics; do
  (cd "$package" && cp ../../LICENSE . && trap 'rm -f LICENSE' EXIT && bun pm pack --destination ../../dist --quiet >/dev/null)
done
pack_version=$(bun -e 'console.log(require(process.argv[1]).version)' "$PWD/packs/classics/dist/maestro-pack.json")
cp -r packs/classics/dist "$build/classics"
tar -czf "dist/classics-$pack_version.tar.gz" --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 \
  -C "$build" classics
tar -czf dist/maestro-skill.tar.gz --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -C skills $(ls skills)
sed -n 's/^\(pi\|claude\|agy\) = "\(.*\)"$/\1 \2/p' mise.toml > dist/harnesses
[ "$(wc -l < dist/harnesses)" -eq 3 ] || { echo "mise.toml does not pin pi, claude and agy" >&2; exit 1; }
(cd dist && sha256sum * > SHA256SUMS)
cp install.sh dist/install.sh
scripts/smoke-install.sh dist
