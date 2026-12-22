import { composition, iter, loop, not, Text } from "@maestro/sdk";
import { hostNode } from "@maestro/sdk/host";

const task = (label: string, text?: unknown) =>
	hostNode("fake.task", {
		label,
		in: text === undefined ? {} : { text },
		out: { text: Text() },
	});

export const loopTwo = composition("loop_two", { examples: [{}] }, () => {
	const result = loop.while((s) => not(s.ok), {
		init: task("seed"),
		step: () => {
			const draft = task("draft");
			iter.parMap([], () => task("worker"), {
				label: "fan",
				onError: "continue",
			});
			return task("check", draft.out.text);
		},
		max: 3,
		tolerate: "rejected",
		label: "rounds",
	});
	return task("after", result.out.text);
});
