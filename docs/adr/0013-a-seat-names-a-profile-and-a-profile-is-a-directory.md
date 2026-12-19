---
status: accepted
---

# A seat names a profile, and a profile is a directory

Agent identity was spread over `roles` config, config profiles and inline role fields in compositions. Beyond a single
workspace it had no shape: a pack could not ship an agent setup a workspace could tune, and a one-off agent had a third
way to be defined. An agent's setup is now one named thing, a profile, which a composition only names.

The shape is:

- **A profile is a directory** whose `profile.yaml` is its manifest, with paths relative to itself bounded by its
  namespace directory, and it may name one `harnessExtras` directory
  ([host-repo README: Fields](../../packages/host-repo/README.md#fields)). Nothing is discovered from the layout.
- **Roots, highest first:** the workspace, the user's config directory, then the pack bundle. The highest root holding a
  name wins it whole, and copying a pack's directory to a higher root is a deliberate shadow of it
  ([Lookup](../../packages/host-repo/README.md#lookup)).
- **A bare name is unowned, a name with `/` is a pack's.** `auditor` resolves in the workspace or user root.
  `classics/builder` resolves in `<root>/profiles/classics/builder/`, then in the bundle's `profiles/builder/`. The
  bundle's manifest names the pack, so a bundle cannot ship another pack's profile. There is no fallback between the two
  forms.
- **A seat names one profile and holds no defaults.** `seat("<name>", { out, verdict, checks })` defaults its profile to
  its own bare name, and `{ profile }` names another. A pack's seat names its profile in full,
  `seat("builder", { profile: "classics/builder" })`. Runtime, limits and context belong to the profile and to config,
  so a call sets none of them, and the command line keeps the last word. A call that needs another budget uses another
  seat bound to another profile.
- **Config tunes and rebinds, in YAML only**, through `profiles:` and `seats:`, resolved at pre-flight and again on a
  resume ([Lookup](../../packages/host-repo/README.md#lookup)). The IR holds the profile name only.

## Considered options

- **Ad-hoc profiles declared in the seat or the composition.** A composition shipped in a pack would carry agent
  settings no workspace could tune by name, and an agent would have two ways to be defined. Rejected: a one-off agent
  ships a profile directory in the roster like any other.
- **Profile inheritance, or merging directories field by field.** Rejected: one profile per seat, the highest root wins
  whole, and finer changes go through config tuning.
- **A search across namespaces** (a bare name falling back to a pack's profile). Rejected: a name says which form it is.
- **A seat's profile defaulting to its name in the declaring pack.** A build knows only its root composition's pack, so
  a classics seat called from a workspace composition would resolve in the workspace's pack. Rejected: a pack's seat
  names `<pack id>/<name>` itself.
- **A reserved `global/` namespace for unowned profiles.** Rejected: a bare name is unowned, so the extra path segment
  added nothing.

## Consequences

- The profile directory, the `profile.yaml` schema, the `profiles:` and `seats:` config keys and the roots are
  contracts: a pack bundle, a workspace and a composition depend on them.
- `.maestro/profiles/` holds profile directories, so today's config profiles move to `.maestro/presets/`, and a pack
  build copies `profiles/` into the bundle.
- The word "role" leaves the vocabulary: `GLOSSARY.md` carries Profile, Seat and Shadow.
