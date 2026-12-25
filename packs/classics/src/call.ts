import {
	Bool,
	Json,
	List,
	Struct,
	Text,
	type Type,
	type ValueOf,
} from "@maestro/sdk";

const MAX_OPTIONS = 4;
const MAX_TEXT = 100;
const MAX_LABEL = 20;

const line = (description: string) =>
	Json<string>(
		{ type: "string", maxLength: MAX_TEXT },
		{ description: `${description}, at most ${MAX_TEXT} characters` },
	);

const label = (description: string) =>
	Json<string>(
		{ type: "string", pattern: "^\\S+$", maxLength: MAX_LABEL },
		{
			description: `${description}, one word of at most ${MAX_LABEL} characters`,
		},
	);

const Option = Struct({
	label: label("the answer the operator types, unlike any other option's"),
	text: line("what the option is"),
	effect: line("what happens when it is picked"),
	reversible: Bool({ description: "whether its effect can be undone" }),
});

const Options: Type<ValueOf<typeof Option>[]> = Json({
	type: "array",
	items: Option.schema,
	minItems: 1,
	maxItems: MAX_OPTIONS,
});

const Recommend = Struct(
	{
		label: label("the label of one of the options"),
		why: line("the reason, read on from 'Recommended: <label>,'"),
	},
	{ description: "the option you recommend; left out when there is none" },
);

const Context = List(
	Struct({
		topic: Text({ description: "a topic of one or two words" }),
		text: Text({ description: "one point under it" }),
	}),
	{ description: "what the decision rests on; [] when nothing" },
);

type Call = {
	ask: string;
	options: ValueOf<typeof Options>;
	recommend?: ValueOf<typeof Recommend>;
	context: ValueOf<typeof Context>;
};

/** A decision asked of a person. The limits keep all but its context on a first 80x24 screen of `maestro approval`. */
export const Call = Json<Call>({
	type: "object",
	properties: {
		ask: line("the question").schema,
		options: Options.schema,
		recommend: Recommend.schema,
		context: Context.schema,
	},
	required: ["ask", "options", "context"],
	additionalProperties: false,
});

const LINE_BREAK = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/g;
// A closed code span, kept as it is, else one character that could open a span, a tag or a comment.
const SPAN_OR_OPENER = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|[\\`<]/g;

const oneLine = (text: string) => text.replace(LINE_BREAK, " ");

const markdownText = (text: string) =>
	oneLine(text).replace(SPAN_OR_OPENER, (found, span) =>
		span ? found : `\\${found}`,
	);

type Form = {
	text: (text: string) => string;
	strong: (text: string) => string;
};

const TERMINAL: Form = { text: oneLine, strong: oneLine };
const MARKDOWN: Form = {
	text: markdownText,
	strong: (text) => `**${markdownText(text)}**`,
};

const optionLines = (options: Call["options"], { text, strong }: Form) =>
	options
		.flatMap((o) => [
			`- ${strong(o.label)}: ${text(o.text)}`,
			`  - Effect${o.reversible ? "" : ", not reversible"}: ${text(o.effect)}`,
		])
		.join("\n");

function recommendedLines(
	{ options, recommend }: Call,
	{ text, strong }: Form,
): string[] {
	if (!recommend) return [];
	const known = options.some((o) => o.label === recommend.label);
	const note = known ? "" : " (names no option)";
	return [
		`Recommended: ${strong(recommend.label)}${note}, ${text(recommend.why)}`,
	];
}

const contextLines = (context: Call["context"], { text, strong }: Form) =>
	context.map((c) => `- ${strong(c.topic)}: ${text(c.text)}`).join("\n");

/** `text` is for an input that an approval's prompt shows, and `labels` for its `answer`. */
export function callText({ call }: { call: Call }): {
	text: string;
	labels: string[];
} {
	const { ask, options, context } = call;
	const decision = [
		optionLines(options, TERMINAL),
		...recommendedLines(call, TERMINAL),
	].join("\n");
	const rest = context.length
		? [`Context\n${contextLines(context, TERMINAL)}`]
		: [];
	const blocks = [TERMINAL.strong(ask), decision, ...rest];
	return {
		text: blocks.join("\n\n"),
		labels: options.map((o) => o.label),
	};
}

/** For a comment on a forge, which the composition posts. */
export function callMarkdown({ call }: { call: Call }): { markdown: string } {
	const { ask, options, context } = call;
	const fold = context.length
		? [
				"<details><summary>Context</summary>",
				contextLines(context, MARKDOWN),
				"</details>",
			]
		: [];
	const blocks = [
		MARKDOWN.strong(ask),
		optionLines(options, MARKDOWN),
		...recommendedLines(call, MARKDOWN),
		...fold,
	];
	return { markdown: blocks.join("\n\n") };
}
