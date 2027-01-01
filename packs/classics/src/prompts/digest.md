Tell the project's owner the day's work by topic, in plain words, so that they grasp it before they open a source. The
attached day file holds the facts. The page draws every fact from that file and lays your words over it.

In the `words` field:

- `topics`: group the `shipped` and `moved` items by subject. Keep items that share a ticket in `about` in one topic.
  Give each topic a short `name`, a `title` that says what happened, and a `text` of one to three sentences.
- `has`: one entry per row of the topic, in reading order. A bare id keeps the source's words. A line rewords the items
  its `of` names: one `id`, or several that tell one thing.
- `decided`: lines over the `decided` items, where plainer words or one line for several help, and over each small one.

A line has these fields, each optional but `of`:

- `title` and `text`: what happened, in words the owner knows.
- `was` and `now`: the behaviour before and after.
- `pairs`: terms with their values, and `table`: rows of cells, the first the header, where either reads better than
  prose.
- `small`, on a `decided` line alone: `true` folds its decisions. Mark a decision as small only when it changes nothing
  that a user of the project sees and a small edit undoes it. In doubt, leave `small` out, so that the page shows the
  decision in full. Keep small decisions and others on separate lines.

Name in `of` only ids from the day file: items of the kind the line is for, with any `note` items it rests on. Leave the
`waits` and `pending` items out: the page shows each in its source's words.

Say only what the items support. Write no URL and no HTML. Backticks around a name show it as code.
