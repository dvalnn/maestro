#!/usr/bin/env bash
# Prints bun's worker flag, --parallel=<n>: the free cores by the load file <loadavg>, at most MAESTRO_CORES. Without the file <n> is MAESTRO_CORES, and without both the flag is bare.
set -euo pipefail

loadavg=${1:?usage: parallel.sh <loadavg>}
share=${MAESTRO_CORES:-}

[ -r "$loadavg" ] || { echo "--parallel${share:+=$share}"; exit 0; }
load=$(cut -d. -f1 "$loadavg")
running=$(cut -d' ' -f4 "$loadavg" | cut -d/ -f1)
[ "$running" -gt "$load" ] && load=$running
n=$(($(nproc) - load))
[ "$n" -ge 2 ] || n=2
[ -n "$share" ] && [ "$share" -lt "$n" ] && n=$share
echo "--parallel=$n"
