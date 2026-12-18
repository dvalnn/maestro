#!/usr/bin/env bash
# Prints the bun flag that sizes the test workers from the load file <loadavg>: --parallel=<n>, or a bare --parallel without the file.
set -euo pipefail

loadavg=${1:?usage: parallel.sh <loadavg>}

[ -r "$loadavg" ] || { echo --parallel; exit 0; }
load=$(cut -d. -f1 "$loadavg")
running=$(cut -d' ' -f4 "$loadavg" | cut -d/ -f1)
[ "$running" -gt "$load" ] && load=$running
n=$(($(nproc) - load))
[ "$n" -ge 2 ] || n=2
echo "--parallel=$n"
