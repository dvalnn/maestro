import { approval, code, composition, iter, List, Text } from "@maestro/sdk";

export const draw = () => ({
	names: ["it's plain", "-wide", "bold, with a margin wider than the terminal"],
});

export const print = (page: { design: string; title: string }) => page;

export const answer = composition("answer", { examples: [{}] }, () => {
	const { out } = code(draw, { out: { names: List(Text()) } });
	const title = approval("What is its title?", {
		label: "-title",
		in: { draft: "Notes" },
		answer: Text(),
	});
	const go = approval("Print it?", { label: "go" });
	const printed = () => {
		const pick = approval("Which of {options}?", {
			label: "pick",
			answer: out.names,
		});
		return code(print, {
			when: go.ok,
			in: { design: pick.out.answer, title: title.out.answer },
			out: { design: Text(), title: Text() },
		});
	};
	return iter.parMap(["eu"], printed, { label: "fan", onError: "stop" });
});
