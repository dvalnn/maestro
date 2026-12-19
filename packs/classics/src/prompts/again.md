The change was fixed after the last round. The findings under `## upheld` are those the earlier review upheld, and
`## answers`, when given, holds what the builder answered to each. `## owed`, when given, holds the findings held for
the owner, and `## excused` the declines an earlier review accepted.

Each finding under `## upheld` has an answer:

- `fixed`: rule on whether it is fixed, and raise it again as a finding if it is not.
- `declined` or `out-of-reach`: do not raise it again. The consolidator rules on a decline; when no consolidator sits,
  the owner settles it.
- Anything under `## owed` or `## excused`: do not raise it again.

Rule first on each of the findings under `## upheld`, which name each finding by its id across the concert. Then rule on
the change as in any round. Number your own findings from `F1`, as always.
