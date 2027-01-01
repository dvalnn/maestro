import { parseArgs } from "node:util";
import { closest } from "@maestro/core";
import type { Host } from "@maestro/core/host";
import type { ConcertFilter } from "@maestro/core/perform";
import { messageOf } from "@maestro/ir";
import type { Environment } from "./config";
import {
	ArgumentError,
	compositionOf,
	EXIT,
	paint,
	parseTour,
	renderWarning,
	STATUSES,
	statusOf,
	table,
	usageError,
	type WarningMore,
	wrapping,
} from "./output";

/** `interrupted` is Ctrl+C; input that ends, as with Ctrl+D, is a `no`. */
export type Answer = "yes" | "no" | "interrupted";

export type Deps = {
	hosts: readonly Host[];
	cwd: string;
	env: Environment;
	stdout(line: string): void;
	/** Adds no newline. */
	stdoutBytes(bytes: Uint8Array): void;
	/** Adds no newline. */
	stderrBytes(bytes: Uint8Array): void;
	stderr(line: string): void;
	/** Absent when stdin is not a terminal. */
	confirm?(question: string): Promise<Answer>;
	/** Absent when stdout is not a terminal. */
	terminal?(): { columns: number; rows: number };
	/** Absent when stderr is not a terminal. */
	stderrTerminal?(): { columns: number };
	/** Throws when it cannot start. */
	startPager?(command: string, env: Readonly<Record<string, string>>): Pager;
	/** Absent unless stdin and stdout are both terminals. */
	screen?: Screen;
	selfCommand: readonly string[];
};

export type Pager = {
	write(bytes: Uint8Array): void;
	close(): Promise<number>;
};

export type Screen = {
	/** `onKey` gets an empty chunk when what is drawn must be drawn again, after a resize or a resume. */
	enter(onKey: (chunk: string) => void): void;
	draw(lines: readonly string[]): void;
	/** Idempotent. */
	leave(): void;
};

export type Colors = { out: boolean; err: boolean };

export const colorOf = (
	{ env, terminal, stderrTerminal }: Deps,
	values: Values,
): Colors => {
	const on = values.color !== false && !env.NO_COLOR && env.TERM !== "dumb";
	const forced = values.color === true || !!env.FORCE_COLOR;
	return {
		out: on && (forced || terminal !== undefined),
		err: on && (forced || stderrTerminal !== undefined),
	};
};

/** How messages on stderr are drawn. `columns` is 0 when stderr is no terminal, so nothing is wrapped. */
export type Look = { color: boolean; columns: number };

export const stderrLook = (deps: Deps, values: Values): Look => ({
	color: colorOf(deps, values).err,
	columns: deps.stderrTerminal?.().columns ?? 0,
});

export function warn(
	deps: Deps,
	values: Values,
	message: string,
	more?: WarningMore,
) {
	if (!isSet(values, "json"))
		deps.stderr(renderWarning(message, stderrLook(deps, values), more));
}

type OptionSpec = {
	type: "string" | "boolean";
	arg?: string;
	desc: string;
	multiple?: boolean;
	short?: string;
	hidden?: boolean;
};

export type Options = Readonly<Record<string, OptionSpec>>;

export type Values = Readonly<
	Record<string, string | boolean | (string | boolean)[] | undefined>
>;

type Example = readonly [comment: string, command: string];

export type Command = {
	usage: string;
	arguments?: readonly (readonly [name: string, what: string])[];
	options: Options;
	/** Set only for a command that prints a finished document, and nothing on stderr after it. */
	pages?: boolean | ((args: readonly string[]) => boolean);
	examples?: readonly Example[];
	execute(args: readonly string[], deps: Deps): Promise<number>;
	/** The flags the form of the command `args` select takes, when narrower than `options`; `--help` lists those. */
	formOptions?(args: readonly string[]): Options;
	help?(args: readonly string[], deps: Deps): Promise<string | undefined>;
};

export const FILTER_OPTIONS = {
	status: {
		type: "string",
		arg: "status",
		desc: `Only concerts that are ${STATUSES.join(", ")}`,
	},
	composition: {
		type: "string",
		arg: "pack.name",
		desc: "Only this composition, as <pack>.<composition>",
	},
	tour: {
		type: "string",
		arg: "slug",
		desc: "Only this tour and the tours under it (epic matches epic.story)",
	},
	workspace: { type: "string", arg: "name", desc: "Only this workspace" },
} as const satisfies Options;

export function filterOf(values: Values): ConcertFilter {
	const tour = textOf(values, "tour");
	return {
		tour: tour === undefined ? undefined : parseTour("--tour", tour),
		workspace: textOf(values, "workspace"),
		status: statusOf(textOf(values, "status")),
		...compositionOf(textOf(values, "composition")),
	};
}

export const COMMON: Options = {
	json: { type: "boolean", desc: "Print one JSON document on stdout" },
	preset: {
		type: "string",
		arg: "name",
		desc: "Layer the preset .maestro/presets/<name>.yaml, else the user's, on the config; repeatable, later ones winning",
		multiple: true,
	},
	config: {
		type: "string",
		arg: "key=value",
		desc: "Set a config key to a YAML value, over the presets; repeatable",
		multiple: true,
		short: "c",
	},
	color: {
		type: "boolean",
		desc: "Color output even when not a terminal; --no-color turns it off",
	},
	debug: { type: "boolean", desc: "Show stack traces" },
	help: { type: "boolean", short: "h", desc: "Show this help" },
};

const forParser = (options: Options) =>
	Object.fromEntries(
		Object.entries(options).map(([name, { type, multiple, short }]) => [
			name,
			{ type, ...(multiple && { multiple }), ...(short && { short }) },
		]),
	);

const PARSER_FLAG = /'(?:-\w, )?(-{1,2}[^' ]+)/;

function parserError(error: unknown, options: Options, fix: string) {
	const [what = "unusable arguments"] = messageOf(error).split(/\. |\n/);
	const flag = PARSER_FLAG.exec(what)?.[1];
	if (flag === undefined) return usageError(what, fix);
	if ((error as NodeJS.ErrnoException).code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION")
		return usageError(
			what.includes("does not take")
				? `${flag} takes no value`
				: `${flag} needs a value`,
			fix,
		);
	const near =
		flag.startsWith("--") && closest(flag.slice(2), Object.keys(options));
	return usageError(
		`unknown flag ${flag}`,
		near ? `Did you mean --${near}?` : fix,
	);
}

type Switch = { name: string; on: boolean };

export type Parsed = {
	values: Values;
	positionals: string[];
	/** The yes-or-no flag directly before the first positional. */
	switchBefore?: Switch;
};

type Token = NonNullable<ReturnType<typeof parseArgs>["tokens"]>[number];

function switchBefore(tokens: readonly Token[]): Switch | undefined {
	const before = tokens[tokens.findIndex((t) => t.kind === "positional") - 1];
	return before?.kind === "option" && before.value === undefined
		? { name: before.name, on: before.rawName !== `--no-${before.name}` }
		: undefined;
}

export function parse(
	options: Options,
	args: readonly string[],
	fix: string,
): Parsed {
	try {
		const { values, positionals, tokens } = parseArgs({
			args: [...args],
			options: forParser(options),
			allowPositionals: true,
			allowNegative: true,
			tokens: true,
		});
		return {
			values: values as Values,
			positionals,
			switchBefore: switchBefore(tokens),
		};
	} catch (error) {
		throw parserError(error, options, fix);
	}
}

// Nothing is refused, so a flag only a later reading knows is skipped.
export const peek = (options: Options, args: readonly string[]): Values =>
	parseArgs({
		args: [...args],
		options: forParser(options),
		allowPositionals: true,
		strict: false,
		allowNegative: true,
	}).values as Values;

/** Whether `arg` is words and no flag, though it starts with a dash as a list does: a flag's name holds no space. */
export const isProse = (arg: string) => /^-[^=\s]*\s/.test(arg);

const peekTokens = (
	options: Options,
	args: readonly string[],
): readonly Token[] =>
	parseArgs({
		args: [...args],
		options: forParser(options),
		allowPositionals: true,
		strict: false,
		allowNegative: true,
		tokens: true,
	}).tokens ?? [];

/** Where the `--` that ends the flags stands in `args`, as `peek` reads them: one that is a flag's value ends nothing. */
export const flagsEnd = (options: Options, args: readonly string[]): number =>
	peekTokens(options, args).find((t) => t.kind === "option-terminator")
		?.index ?? args.length;

export function splitFirst(options: Options, args: readonly string[]) {
	const at = peekTokens(options, args).find((t) => t.kind === "positional");
	return {
		first: at?.value,
		lead: args.slice(0, at?.index ?? args.length),
		rest: args.filter((_, i) => i !== at?.index),
	};
}

export const textOf = (values: Values, name: string) => {
	const value = values[name];
	return typeof value === "string" ? value : undefined;
};

export const textsOf = (values: Values, name: string) =>
	[values[name] ?? []].flat().filter((v) => typeof v === "string");

export const isSet = (values: Values, name: string) => values[name] === true;

type Question = {
	text: string;
	/** Why the command asks, such as `prune asks before it deletes`. */
	reason: string;
	/** Prints the command's words for a no. */
	declined(): void;
};

/** The exit code of a question not answered with a yes; `undefined` when the command may go on. */
export async function declinedExit(
	deps: Deps,
	values: Values,
	{ text, reason, declined }: Question,
): Promise<number | undefined> {
	if (isSet(values, "yes")) return undefined;
	if (!deps.confirm)
		throw usageError(
			`${reason}, and there is no terminal to ask on`,
			"Pass --yes",
		);
	const answer = await deps.confirm(text);
	if (answer === "yes") return undefined;
	declined();
	return answer === "interrupted" ? EXIT.interrupted : EXIT.ok;
}

export function only(
	positionals: readonly string[],
	what: string,
	fix: string,
	verb?: string,
): string {
	const [first, ...rest] = positionals;
	const lead = verb === undefined ? "" : `${verb} `;
	if (first === undefined)
		throw new ArgumentError(`${lead}needs a ${what}`, fix);
	if (rest.length > 0)
		throw new ArgumentError(
			`${lead}takes one ${what}, got ${positionals.length}`,
			fix,
		);
	return first;
}

export const without = (options: Options, ...names: string[]): Options =>
	Object.fromEntries(
		Object.entries(options).filter(([name]) => !names.includes(name)),
	);

// A command that reads no config (ADR 0019) takes no `--preset` or `-c`.
export const RECORDED: Options = without(COMMON, "preset", "config");

export const SHARED: Options = without(COMMON, "json");

const flagName = (name: string, o: OptionSpec) =>
	`${o.short ? `-${o.short}, ` : "    "}--${name}${o.arg ? ` <${o.arg}>` : ""}`;

const sharedNames = (options: Options) =>
	Object.entries(SHARED)
		.filter(([name]) => Object.hasOwn(options, name))
		.map(([name, { short }]) => `${short ? `-${short}/` : ""}--${name}`)
		.join(", ");

export function sharedFlags(color: boolean, columns = 0): string {
	return flagRows(Object.entries(SHARED), color, columns);
}

// 0 when stdout is not a terminal, so help is not wrapped.
export const columnsOf = ({ terminal }: Deps) => terminal?.().columns ?? 0;

function flagRows(
	entries: readonly (readonly [string, OptionSpec | undefined])[],
	color: boolean,
	columns: number,
): string {
	const rows = entries.flatMap(([name, o]) =>
		o ? [[flagName(name, o), o.desc]] : [],
	);
	return table(
		rows.map(([flag = "", desc = ""]) => [
			`  ${flag.slice(0, flag.search(/\S/))}${paint("cyan", flag.trim(), color)}`,
			desc,
		]),
		false,
		wrapping(columns),
	);
}

export function helpOf(
	command: Command,
	summary: string,
	extra?: string,
	color = false,
	options: Options = command.options,
	columns = 0,
): string {
	const heading = (text: string) => paint("bold", text, color);
	const own = Object.entries(options).filter(
		([name, o]) => !o.hidden && !Object.hasOwn(SHARED, name),
	);
	const sections = [
		summary,
		`${heading("Usage:")} maestro ${command.usage}`,
		command.arguments &&
			`${heading("Arguments:")}\n${table(
				command.arguments.map(([name, what]) => [`  ${name}`, what]),
				false,
				wrapping(columns),
			)}`,
		`${heading("Flags:")}\n${flagRows(own, color, columns)}`,
		extra,
		command.examples &&
			`${heading("Examples:")}\n${command.examples.map(([comment, run]) => `  # ${comment}\n  ${run}`).join("\n")}`,
		`Common flags: ${sharedNames(options)} (see 'maestro --help')`,
	];
	return sections.filter((section) => section !== undefined).join("\n\n");
}
