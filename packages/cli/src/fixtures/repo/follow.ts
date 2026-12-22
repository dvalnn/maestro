import { check, Lane, read } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";

export const follow = composition(
	"follow",
	{ params: { from: Lane }, examples: [{ from: "c.parMap[risk]/skeptic" }] },
	({ from }) =>
		check(read(from), { run: "grep -q marked mark.txt" }, { label: "look" }),
);
