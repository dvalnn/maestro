import { fresh, MarkdownOut, seat } from "@maestro/host-repo-sdk";
import { composition, loop, not } from "@maestro/sdk";

const smoke = seat("smoke", {
	verdict: true,
	out: { notes: MarkdownOut("notes.md") },
});

const review = () => smoke({ label: "review", task: "rule", lane: fresh() });

export const rounds = composition("rounds", { examples: [{}] }, () =>
	loop.while((s) => not(s.ok), {
		init: review(),
		step: () => review(),
		max: 3,
		tolerate: "rejected",
		label: "rounds",
	}),
);
