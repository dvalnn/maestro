import { Masterclass, planner, sealedBase } from "@maestro/classics";
import { settle } from "@maestro/classics/code";
import { read } from "@maestro/host-repo-sdk";
import { code, composition, Markdown, Optional } from "@maestro/sdk";
import PLANNER from "./masterclass/prompts/planner.md" with { type: "text" };
import PLAIN from "./prompts/_plain.md" with { type: "text" };
import { fileOf, task } from "./shared";

// ADR 0008: a code node's function must be exported by its composition file.
export * from "@maestro/classics/code";

export const masterclass = composition(
	"masterclass",
	{
		doc: [
			"Merge many concerts' lessons, obstacles and sightings into proposals for the factory. Read-only: it leaves no",
			"changeset. A planner clusters them, drops what the backlog or the factory already covers, and proposes a kind,",
			"target, title and wording for each: a prompt, standard, composition, config, check or code.",
		].join("\n"),
		params: {
			lessons: Markdown({
				description:
					"The lessons to merge: one `## <concert id> · <tour>` heading per concert, oldest first, with one bullet per lesson; ` · read` ends the heading of a concert an earlier masterclass read",
			}),
			reports: Optional(
				Markdown({
					description:
						"The obstacles and sightings to merge, under the same concert headings as `lessons`, one bullet each; a sighting reads `path · cites · text`",
				}),
			),
			backlog: Markdown({
				description:
					"The backlog snapshot triage takes (`snapshot` in scripts/factory/pick.ts): the open and recently closed issues",
			}),
		},
		examples: [{}],
	},
	({ lessons, reports, backlog }) => {
		const base = sealedBase();
		const planned = planner({
			label: "planner",
			task: task(PLANNER, PLAIN),
			lane: read(base),
			attachments: {
				lessons: {
					artifact: fileOf(lessons, "lessons"),
					hint: "first, for the lessons to merge, one heading per concert, oldest first, a heading ending in `· read` marking a concert an earlier masterclass read",
				},
				...(reports && {
					reports: {
						artifact: fileOf(reports, "reports"),
						hint: "for the obstacles and sightings to merge, under the lessons' concert headings",
					},
				}),
				backlog: {
					artifact: fileOf(backlog, "backlog"),
					hint: "for the open and recently closed issues, to drop a promotion one already proposes",
				},
			},
			reply: { masterclass: Masterclass },
		});
		return code(settle, {
			in: {
				masterclass: planned.out.masterclass,
				lessons,
				reports,
			},
			out: { masterclass: Masterclass },
			label: "settle",
		});
	},
);
