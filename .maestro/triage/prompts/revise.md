Revise the plan you wrote by the attached findings: the spec check's, and each requirement that breaks the EARS shape.

- Settle each finding in the spec, by correcting the claim or requirement it names or by dropping detail the spec does
  not need. Give the `plan` reply field again, whole, after piping it to `check ears` again on standard input.
- A finding that opens with `Child <n>` is settled in that child's fields, and you give the whole `children` list again.
- A finding opens with its checklist item's name, which sets your order:
  - `Premise`: correct the false claim in the spec. When the whole ask rests on the false premise, ask the owner in
    `questions` and do not rewrite the ask.
  - `YAGNI`: drop the item from the spec and list it under `excluded`. Do not file it as an issue.
  - `Split`: fold the child it names into the child it serves, or merge the two children that make the same change. For
    a split one change could build, give `ready-for-agent` with one spec instead.
- Keep a diagnose question the plan asked in `questions`, unless an owner's reply answers it.
- A finding only the owner can rule on, such as a security trade-off or behaviour the ask and the replies leave open,
  goes in `questions`, shaped as the reply schema gives, not in the spec.
