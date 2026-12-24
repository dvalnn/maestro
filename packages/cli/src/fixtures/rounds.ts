import { appendFileSync } from "node:fs";
import {
	approval,
	code,
	composition,
	Enum,
	loop,
	not,
	reject,
	Text,
} from "@maestro/sdk";

export function seed() {
	return reject("first draft", { answer: "accept" as const });
}

export function revise({
	trace,
	index,
	reason,
}: {
	trace: string;
	index: number;
	reason: string;
}) {
	appendFileSync(trace, `revise ${index}\n`);
	return { draft: reason };
}

export async function render({
	trace,
	index,
	draft,
}: {
	trace: string;
	index: number;
	draft: string;
}) {
	appendFileSync(trace, `render ${index}\n`);
	while (await Bun.file(`${trace}.pause-${index}`).exists())
		await Bun.sleep(20);
	return { page: draft };
}

export const rounds = composition(
	"rounds",
	{ examples: [{ trace: "trace" }], params: { trace: Text() } },
	({ trace }) =>
		loop.doWhile((result) => not(result.ok), {
			init: code(seed, { out: { answer: Enum(["accept"]) } }),
			step: (state, index) => {
				const {
					out: { draft },
				} = code(revise, {
					in: { trace, index, reason: state.reason },
					out: { draft: Text() },
				});
				const {
					out: { page },
				} = code(render, {
					in: { trace, index, draft },
					out: { page: Text() },
				});
				return approval("Review: {page}", {
					label: "review",
					in: { page },
					answer: ["accept"],
				});
			},
			max: 3,
			tolerate: "rejected",
			label: "rounds",
		}),
);
