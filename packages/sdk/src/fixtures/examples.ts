// Worked examples from sdk-spec that need no host.

import { hostNode } from "../host";
import {
	Bool,
	code,
	composition,
	firstOk,
	Int,
	iter,
	List,
	loop,
	not,
	type Ref,
	Text,
	use,
} from "../index";
import { buildValid } from "./context";
import { renderOk } from "./workers";

const task = (inputs: Record<string, unknown>, label?: string) =>
	hostNode("fake.task", { label, in: inputs, out: { text: Text() } });

const check = (text: Ref<string>) =>
	hostNode("fake.check", { in: { text }, out: { text: Text(), logs: Text() } });

export const fixUntilGreen = composition(
	"fix_until_green",
	{
		ports: { draft: Text(), prompt: Text() },
		params: { maxRepairs: Int({ default: 2 }) },
	},
	({ maxRepairs }, { draft, prompt }) =>
		loop.while((checked) => not(checked.ok), {
			init: check(draft),
			step: (checked, i) =>
				check(task({ prompt, failures: checked.out.logs, index: i }).out.text),
			max: maxRepairs,
			tolerate: "rejected",
		}),
);

const Params = {
	models: List(Text(), { default: ["small", "large"] }),
	prompt: Text({ default: "write it" }),
};

const triedOn = (model: Ref<string>, prompt: string) =>
	use(fixUntilGreen, { draft: task({ prompt, model }).out.text, prompt });

export const escalate = composition(
	"escalate",
	{ params: Params, examples: [{}] },
	({ models, prompt }) =>
		iter.find(
			models,
			(m) => triedOn(m, prompt),
			(r) => r.ok,
		),
);

export const fanout = composition(
	"fanout",
	{ params: Params, examples: [{}] },
	({ models, prompt }) =>
		firstOk(
			iter.parMap(models, (m) => triedOn(m, prompt), { onError: "continue" })
				.out.results,
		),
);

export const planPanel = composition(
	"plan_panel",
	{
		params: { angles: List(Text(), { default: ["risk", "cost"] }) },
		examples: [{}],
	},
	({ angles }) => {
		const scout = task({ prompt: "scout" }, "scout");
		const plans = iter.parMap(
			angles,
			(a) => task({ prompt: a, context: scout.out.text }, "plan"),
			{ onError: "continue" },
		);
		const good = code(renderOk, {
			in: { plans: plans.out.results },
			out: { text: Text(), nonEmpty: Bool() },
		});
		const synthesis = hostNode("fake.task", {
			label: "synthesis",
			when: good.out.nonEmpty,
			in: { prompt: good.out.text },
			out: { text: Text() },
		});
		return firstOk<unknown>(
			[synthesis.out.text, firstOk(plans).out.value.get("text")],
			{ label: "answer" },
		);
	},
);

export const planPanelIr = () => buildValid(planPanel);
