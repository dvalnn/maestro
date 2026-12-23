import { changeset, fork, Lane } from "@maestro/host-repo-sdk";
import { composition, Markdown, use } from "@maestro/sdk";
import { fileOf } from "./moves";
import FIX_FINDINGS from "./prompts/fix-findings.md" with { type: "text" };
import { maxRepairs, repairUntilGreen } from "./repair";
import { builderOf } from "./seats";
import { PACK, testsParam } from "./types";

export const fixFindings = composition(
	"fix_findings",
	{
		pack: PACK,
		doc: "Fix the findings in a file on a fork of a recorded lane version, repair it until the target's checks pass, and leave the earlier change and the fix as one patch series. Runs no review.",
		params: {
			change: Lane,
			findings: Markdown({
				description:
					"The file of findings to fix, which the fix agent and each repair read whole",
			}),
			maxRepairs,
			tests: testsParam,
		},
		examples: [{}],
	},
	({ change, findings, maxRepairs, tests }) => {
		const spec = fileOf(findings, "findings");
		const fixed = builderOf(tests)({
			label: "fix",
			task: FIX_FINDINGS,
			lane: fork(change),
			attachments: {
				findings: { artifact: spec, hint: "first, for what to fix" },
			},
		});
		const green = use(
			repairUntilGreen,
			{ lane: fixed.out.lane, session: fixed.out.session, spec },
			{ params: { maxRepairs, tests } },
		);
		return changeset(green.out.lane, { label: "result" });
	},
);
