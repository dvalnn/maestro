#!/usr/bin/env bash
# Runs bun test on the given test file paths, or on every test, with the worker flag <parallel> and an optional -t <pattern>.
set -euo pipefail

parallel=${1:?usage: test.sh <parallel-flag> [test-file... | -t <pattern>]}
shift
targets=()
pattern=()
refuse() {
  echo "just test takes test file paths and -t <pattern>; for other flags, run bun test ./<file> <flag>" >&2
  exit 2
}
while [ "$#" -gt 0 ]; do
  case "$1" in
    -t | --test-name-pattern)
      [ "$#" -ge 2 ] || refuse
      pattern+=("$1" "$2")
      shift
      ;;
    /* | ./*) targets+=("$1") ;;
    -*) refuse ;;
    *) targets+=("./$1") ;;
  esac
  shift
done
[ "${#targets[@]}" -gt 0 ] || targets=(./ ./.maestro)
exec bun test "$parallel" --only-failures "${pattern[@]}" "${targets[@]}"
