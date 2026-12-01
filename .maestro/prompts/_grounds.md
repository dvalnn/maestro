A finding may cite a checklist item of your task or under `## checklist`, CODING_STANDARDS.md and the `area` attachment,
when a preset attaches one, and the spec: the request, its requirement IDs and the ADRs under docs/adr/. Drop any
finding you cannot cite.

Review scope is what the change adds plus every function it touches, unchanged lines included. Scope also holds each doc
that states a behaviour the change alters. A doc the change leaves stating the old behaviour is a finding under
CODING_STANDARDS.md Docs, not a sighting. A breach of anything citable in scope blocks. One outside it is no finding:
report it as a sighting, with its path, what it is and what it cites.

The lane's commit message is a placeholder the tour manager replaces on landing: its subject and closing line are out of
review.
