import { changeset, check, fresh } from "@maestro/host-repo-sdk";
import { type ArtifactRef, code, composition, Dir, File } from "@maestro/sdk";

// ADR 0008: a code node's function must be exported by its composition file.
/** The composition's outputs, the check's `logs` and the `changeset` of its writes, as they are. */
export function landed({
	logs,
	changeset,
}: {
	logs: ArtifactRef;
	changeset: ArtifactRef;
}) {
	return { logs, changeset };
}

export const landingCheck = composition(
	"landing-check",
	{
		doc: "Run `just check` on a fresh lane cut at target.base, in the lane's sandbox, so the factory checks a merge without running its code on the tick's host. Leaves the check's logs and a changeset of what it wrote, which fmt and lint write.",
		params: {},
		examples: [{}],
	},
	() => {
		const checked = check(
			fresh(),
			{ run: "just check", timeout: "30m" },
			{ label: "check" },
		);
		// A rejected check still hands its logs on: the tolerant edges let the dependents run after it.
		const writes = changeset(checked.out.lane, {
			label: "changeset",
			tolerate: "rejected",
		});
		return code(landed, {
			in: { logs: checked.out.logs, changeset: writes.out.changeset },
			out: { logs: File(), changeset: Dir() },
			label: "landed",
			tolerate: "rejected",
		});
	},
);
