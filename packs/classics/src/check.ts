import { check, fresh, read } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";
import { SUBJECT, subjectOf } from "./review";
import { PACK } from "./types";

export const targetChecks = composition(
	"check",
	{
		pack: PACK,
		doc: "Run every check of target.checks, with no agent, on a lane version, on target commits, or on the target's base, plus any target.seed, when given neither. Settles as the worst check: failed when one cannot run, else rejected when one rejects.",
		params: SUBJECT,
		examples: [{}],
	},
	({ change, revs }) => {
		const subject = subjectOf("check", change, revs);
		const lane = subject === undefined ? fresh() : read(subject);
		return check(lane, undefined, { label: "checks" });
	},
);
