The change was fixed after the last round. Under `## upheld` are the findings the earlier round upheld, and under
`## answers`, when given, what the builder answered to each. Under `## owed`, when given, are the findings held for the
owner, and under `## excused` the declines an earlier round accepted. Each finding's `id` names it across the concert,
and none of this round's equals an earlier one.

- Rule on each answer `declined` in `declines`: the earlier finding's `id` as `finding`, and why. Set `accepted` true
  only when the builder's reason cites a spec line or a fact you can check in the code. `declines` is `[]` when none.
- Do not uphold a finding that raises again an accepted decline, an out-of-reach answer, an `## owed` finding or an
  `## excused` one.
- A decline you reject stands as the earlier finding, upheld again. List each re-raise of it in `duplicates`, with the
  earlier `id` as `of`, and not in `upholds`.
- `shownBy` may also name an `## owed` finding or one answered out-of-reach.
- Give each finding you uphold a `class`. Read the diff to choose:
  - `persists`: it raises again a finding under `## upheld`. Name that finding's `id` as `raises`.
  - `new on fix`: the builder's fix introduced it.
  - `new on original`: it was in the code before the fix, whether or not the fix edited that line.
