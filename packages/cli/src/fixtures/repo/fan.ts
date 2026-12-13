// A bare composition: a changeset in a scope, and one per item of a parMap.

import { apply, changeset, check, fork, fresh } from "@maestro/host-repo-sdk";
import { composition, iter, loop, not, use } from "@maestro/sdk";

const inner = composition("inner", { examples: [{}] }, () => {
	const { lane } = check(fresh(), { run: "echo inner > a.txt" }).out;
	const { changeset: set } = changeset(lane, { label: "innerSet" }).out;
	// Applied after innerSet settles, so a lane taken from here has innerSet behind it.
	return apply(fresh(), set, { label: "settled" }).out.lane;
});

export const fan = composition("fan", { examples: [{}] }, () => {
	const innerLane = use(inner, {});
	loop.doWhile((result) => not(result.ok), {
		// A data edge from inner, so the loop starts after innerSet settles and nestedSet settles last.
		init: check(fork(innerLane), { run: "true" }, { label: "start" }),
		step: () => {
			iter.parMap(
				["lens", "risk"],
				() =>
					changeset(check(fresh(), { run: "echo nested > a.txt" }).out.lane, {
						label: "nestedSet",
					}),
				{ label: "fan", onError: "stop" },
			);
			return check(fresh(), { run: "true" }, { label: "finish" });
		},
		max: 1,
		label: "rounds",
	});
	return iter.parMap(
		["x", "y"],
		() =>
			changeset(check(fresh(), { run: "echo set > a.txt" }).out.lane, {
				label: "set",
			}),
		{ onError: "stop" },
	);
});
