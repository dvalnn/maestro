#!/usr/bin/env bash
# Fails when a line of a text file under the current folder starts with a conflict marker of git or jj.
set -euo pipefail

# `(> ){6}>` is what Prettier makes of a closing marker in Markdown. No `=` line: a setext heading uses it.
# grep exits 1 only when it read every file and matched none; a file it cannot read gives 2, match or not.
status=0
grep -rnIE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=.jj '^(<{7,}|>{7,}|%{7,}|\+{7,})( |$)|^(> ){6}>' . >&2 || status=$?
case $status in
  1) exit 0 ;;
  0) echo "conflict markers left: resolve the conflict at each line above" >&2 ;;
  *) echo "files left unread: resolve the conflict at any line above, then fix each read error" >&2 ;;
esac
exit 1
