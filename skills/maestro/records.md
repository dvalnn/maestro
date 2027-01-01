# Records

How to read what a concert left: its instances, their outputs and artifacts, and its lanes.

## Instances

`maestro ls <id>` lists the concert's node instances in graph order: instance, status, `stale`, reason.

- `maestro ls <id> <instance>` lists one instance alone, with its activity while it runs: name it as `ls <id>` does, or
  by a unique ending of whole segments, such as `repair`.
- An instance name shows its place: `loop[0]/repair` is a loop's first repair, `parMap[risk]/skeptic` the skeptic of
  item `risk`.
- `stale` marks a row an earlier attempt of a resumed concert left, neither kept nor replaced.
- The reason of the instance the closing block's `at` names is the concert's root cause.
- `ls <id> --json` gives the concert's row, `metrics` and `instances`, one row per instance. A row holds its `name`,
  `status`, `stale`, timings, `tokens`, `reason` and `notes`. An agent's adds `harness`, `model`, `thinking` and
  `profile`.
- Under the table, `ls <id>` shows each running agent's time and tokens against its limits, and what its lane changed.
  It also shows a repeated call and the last three events. Read it before you kill a concert.
- In `--json` a running row holds these as `tokens`, `limits`, `lane`, `repeats` and `last`, its latest event. They go
  when it settles, except `tokens`. The concert's own `tokens` leaves a running agent's spend out.
- A concert's row has `elapsedMs`, and `heldMs` and `stoppedMs`, the parts of it spent at an approval and with nothing
  running. The rest is work. Both are left out where the record cannot tell them.
- `ls --json` gives `held` on each row: the oldest open approval as `{instance, prompt, askedAt, live}`, or `null`.
  `live` is `false` when no process runs the concert: a ruling on it then waits for a `resume`.
- `ls --json` gives `keep` on each row: whether the concert is marked to keep, so that no broad prune deletes it.
- `ls <id> --trace` lists the steps the result rests on, each with its class. Read it before you take a result as
  evidence.
  - `checked`: a tool made it. `claimed`: an agent said it, or it rests on a claim. `ruled`: an operator decided it.
  - A class covers its own step, not the concert. Every param and constant is claimed, and so is a `code` or `assert`
    step that a resume kept.
  - With `--json` it is `{id, status, steps}`, each step's class in `basis` and an operator's answer in `answer`.
  - A concert that runs, or ended at no step, has no trace: exit 1.
- `ls <id> <instance> --json` gives one instance in full. It adds `metrics`, `report`, `outputs`, `inputs` and
  `artifacts` to its row. An agent's adds `session`, its `environment` faults and, once settled, `ranOn`. `outputs` are
  an agent's reply fields, also in its `staged/outputs.yaml`, or a code node's values. `inputs` are the values a leaf
  was fed on its wired ports; literal ports are in the IR. An artifact is its path in the concert's artifact directory.
- `ranOn` is `{model, harnessVersion, maestroVersion}`: the model that answered, not the requested `model` of the row,
  and the versions that ran it. `null`, or `not known` in text, means the harness did not report it, or the run is older
  than the field.
- `maestro ls --report <field> --json`, such as `--report sightings`, gives each entry of that report field across the
  concerts `ls` lists, as `{concert, node, instance, entry}`; add `--tour`, `--all` or another filter to choose them.
- `maestro config <id> --json` gives the params, presets, `-c` flags, limits and config a concert was performed under.
  An encore's adds `encore`, what it was asked: `{of, guidance, rejected, start}`, its own words last in `guidance`.

## What each node leaves

- An agent: `report`, `{ summary, gaps?, obstacles?, lessons?, sightings? }`; `staged`, a directory of its task
  (`prompt.md`), its system prompt (`instructions.md`: the profile's instructions, then the host's frame) and each
  correction turn (`correction-1.md` on); `lane`, its version; and each declared output.
- A check: `logs`, each line it ran and its output; `lane`, unless it only read one.
- A changeset node: `changeset` ([changesets.md](changesets.md)).

## Artifacts

- `maestro art ls <id>` lists artifacts: instance, port, path relative to the artifacts directory it prints first,
  `stale`. `--json` keeps absolute paths.
- On a terminal the listing fits the width. Its path column cuts with `…`, and a cut adds a `Full paths` hint.
- `maestro art show <id> <instance>` prints each file of an instance's artifacts, after a `══ <file>` line when there
  are several; `maestro art show <id> <instance> <file>` prints one, so it pipes. A file is its artifact's basename plus
  any inner path, such as `staged/prompt.md`. `--path` prints paths instead. An instance with no artifacts exits 1.

## Lane refs

A lane version is written `<concert id>.<node instance>`, such as `01a15170-e9ec-7089-81d3-c7af21271198.test`; a
`perform` prints one as a `lane` output, and `ls <id>` names each instance. A later composition takes one as a `Lane`
param and can fork it, read it or make it a changeset, never extend it. Lane versions stay until their concert is
pruned.

While its concert runs, a lane's working tree is `hosts/repo/<target id>/lanes/<concert id>/<instance>/work` under the
data root, under the last instance that extended it, URL-encoded (`loop[0]/repair` is `loop%5B0%5D%2Frepair`). Versions
are sealed in the host's git store. The working tree goes when its concert settles, and a fork, a read or a resume
checks it out again.

## Data root

`$XDG_DATA_HOME/maestro` (default `~/.local/share/maestro`); set `$XDG_DATA_HOME` to move it:

| Path                             | Holds                                                                      |
| -------------------------------- | -------------------------------------------------------------------------- |
| `record.db`                      | The record of concerts, node instances and events (SQLite)                 |
| `concerts/<id>/artifacts/<path>` | Each artifact, at the `path` its JSON shows                                |
| `hosts/repo/<target id>/`        | The repo host's lanes, versions, sessions and partials, per target[^store] |

[^store]:
    An agent's session is `sessions/<concert>.<instance>/`, URL-encoded, and `<concert>.<instance>#<k>` for session k a
    handoff started, its transcript under `harness/` and its last turn in `turn.json`; `latest/<concert>/<instance>`
    names the latest session each agent instance ran, which an encore continues; a failed agent's partial work is
    `partials/<concert>.<instance>/<n>/`, read with `cs --partial`.
