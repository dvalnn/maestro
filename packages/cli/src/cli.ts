import { closest } from "@maestro/core";
import { UnreadableConcert } from "@maestro/core/perform";
import { type Diagnostic, IR_VERSION, messageOf } from "@maestro/ir";
import { SDK_VERSION } from "@maestro/sdk/loader";
import pkg from "../package.json";
import {
	COMMON,
	type Command,
	colorOf,
	columnsOf,
	type Deps,
	helpOf,
	isProse,
	isSet,
	type Look,
	type Options,
	parse,
	peek,
	sharedFlags,
	splitFirst,
	stderrLook,
} from "./command";
import { placesOf } from "./config";
import {
	ArgumentError,
	CliError,
	diagnosedExit,
	diagnosticsOf,
	EXIT,
	hinted,
	jsonOf,
	paint,
	prose,
	renderDiagnostics,
	table,
	usageError,
	wrapping,
} from "./output";
import { withPager } from "./pager";

// A verb is loaded when it is named, so a command pays only for the code it uses.
type Verb = {
	name: string;
	alias?: string;
	summary: string;
	load(): Promise<Command>;
};

const VERBS: readonly Verb[] = [
	{
		name: "compose",
		alias: "c",
		summary: "Build a composition and check it, without performing it",
		load: async () => (await import("./compose")).compose,
	},
	{
		name: "perform",
		alias: "p",
		summary: "Perform a composition as a concert",
		load: async () => (await import("./perform")).perform,
	},
	{
		name: "resume",
		alias: "r",
		summary: "Resume a failed or rejected concert",
		load: async () => (await import("./perform")).resume,
	},
	{
		name: "encore",
		alias: "e",
		summary: "Improve a concert's result with guidance, as a new concert",
		load: async () => (await import("./perform")).encore,
	},
	{
		name: "ls",
		summary: "List concerts, or the node instances of one",
		load: async () => (await import("./records")).ls,
	},
	{
		name: "wait",
		alias: "wt",
		summary: "Wait for a concert to settle or hold at an approval",
		load: async () => (await import("./records")).wait,
	},
	{
		name: "watch",
		alias: "w",
		summary: "Show a concert's node instances live until it settles",
		load: async () => (await import("./watch")).watch,
	},
	{
		name: "kill",
		alias: "k",
		summary: "Stop a running concert",
		load: async () => (await import("./records")).kill,
	},
	{
		name: "approval",
		alias: "ap",
		summary: "List the open approvals, or rule on one",
		load: async () => (await import("./records")).approval,
	},
	{
		name: "config",
		alias: "cfg",
		summary:
			"Show a composition's or a concert's config and where each value came from",
		load: async () => (await import("./compose")).config,
	},
	{
		name: "agent",
		alias: "ag",
		summary: "List agent profiles, or show one's environment",
		load: async () => (await import("./agent")).agent,
	},
	{
		name: "repertoire",
		alias: "rep",
		summary: "List installed packs and their compositions",
		load: async () => (await import("./repertoire")).repertoire,
	},
	{
		name: "keep",
		summary: "Mark concerts to keep, so that no broad prune deletes them",
		load: async () => (await import("./keep")).keep,
	},
	{
		name: "prune",
		summary: "Delete settled concerts and what they hold",
		load: async () => (await import("./prune")).prune,
	},
	{
		name: "changeset",
		alias: "cs",
		summary: "Show a concert's changeset, or apply it to a checkout or drop it",
		load: async () => (await import("./changeset")).changeset,
	},
	{
		name: "artifact",
		alias: "art",
		summary: "List a concert's artifacts, or show an instance's files",
		load: async () => (await import("./artifact")).artifact,
	},
	{
		name: "tour",
		alias: "t",
		summary: "List the tours, put concerts on one, or take them off",
		load: async () => (await import("./records")).tour,
	},
];

const versionLine = () =>
	`maestro ${pkg.version} (sdk ${SDK_VERSION}, ir ${IR_VERSION}, bun ${Bun.version})`;

const EXIT_MEANINGS: Readonly<Record<keyof typeof EXIT, string>> = {
	ok: "Done, or the concert settled ok",
	failed:
		"The concert settled failed, a composition or config does not build, or the command could not do what it said",
	usage: "Usage error: bad arguments",
	rejected: "The concert settled rejected, or cs apply left conflicts",
	held: "wait found the concert held at an approval, still running",
	timeout: "wait --timeout passed, the concert still running",
	hungUp: "Stopped by SIGHUP",
	interrupted: "Stopped by Ctrl-C",
	terminated: "Stopped by SIGTERM",
};

const ENVIRONMENT: readonly (readonly [string, string])[] = [
	["NO_COLOR", "Turn color off, when not empty"],
	["FORCE_COLOR", "Color output even when not a terminal, when not empty"],
	["TERM", "dumb turns color off"],
	[
		"PAGER",
		"The pager for a finished document on a terminal (default less -FRX); empty or cat turns paging off",
	],
	["MAESTRO_TOUR", "The tour a new concert joins when --tour is not given"],
	[
		"XDG_CONFIG_HOME",
		"Where maestro/ holds the user config, presets and .env (default ~/.config)",
	],
	[
		"XDG_DATA_HOME",
		"Where maestro/ holds concerts and installed packs (default ~/.local/share)",
	],
];

const rootHelp = (color: boolean, columns = 0) => {
	const heading = (text: string) => paint("bold", text, color);
	return [
		`${heading("Usage:")} maestro <command> [flags]`,
		"",
		heading("Commands:"),
		table(
			VERBS.map((v) => [
				`  ${paint("cyan", v.name, color)}`,
				v.alias ? `(${v.alias})` : "",
				v.summary,
			]),
			false,
			wrapping(columns),
		),
		"",
		heading("Flags:"),
		table(
			[
				[
					`  ${paint("cyan", "--version", color)}`,
					"Print the maestro, SDK, IR and Bun versions",
				],
				[
					`  ${paint("cyan", "--data-root", color)}`,
					"Print the directory that holds maestro's record and packs",
				],
				[`  ${paint("cyan", "--help", color)}`, "Show this help"],
			],
			false,
			wrapping(columns),
		),
		"",
		heading("Common flags:"),
		prose("Each command lists the flags it takes.", columns),
		sharedFlags(color, columns),
		"",
		heading("Exit codes:"),
		table(
			Object.entries(EXIT).map(([name, code]) => [
				`  ${code}`,
				EXIT_MEANINGS[name as keyof typeof EXIT],
			]),
			false,
			wrapping(columns),
		),
		"",
		heading("Environment:"),
		table(
			ENVIRONMENT.map(([name, what]) => [`  ${name}`, what]),
			false,
			wrapping(columns),
		),
		"",
		prose(
			"See 'maestro <command> --help', or 'maestro help <command>', for a command's flags.",
			columns,
		),
	].join("\n");
};

type At = { name: string; usage: string; examples: boolean };

function argumentText(error: ArgumentError, at: At): string {
	const [what, fix] = error.message.split("\n");
	const see = at.examples
		? `, or see 'maestro ${at.name} --help' for examples`
		: "";
	return `maestro ${at.name} ${what}\n${fix}${see}`;
}

const usageLine = (at: At) =>
	`Usage: maestro ${at.usage.replace(/ +\[flags\]| +\(alias: \w+\)/g, "")}`;

function plain(error: unknown, debug: boolean, at?: At): string {
	if (debug && error instanceof Error && error.stack) return error.stack;
	return error instanceof ArgumentError && at
		? argumentText(error, at)
		: messageOf(error);
}

const unexpected = (message: string) =>
	`unexpected: ${message.replace(/\s*\n\s*/g, " ")}\nThis is a bug in maestro. Rerun with --debug and report it upstream with the output`;

// The system's codes for a path that its permissions or file type rule out, in plain words.
const REFUSALS: ReadonlyMap<unknown, string> = new Map([
	["EACCES", "permission denied"],
	["EPERM", "operation not permitted"],
	["ENOTDIR", "not a directory"],
	["EISDIR", "is a directory"],
	["EEXIST", "file already exists"],
	["EROFS", "read-only file system"],
]);

function refusedPath(error: unknown): string | undefined {
	if (!(error instanceof Error && "code" in error && "path" in error))
		return undefined;
	const reason = REFUSALS.get(error.code);
	if (!reason || typeof error.path !== "string") return undefined;
	return `cannot use ${error.path}: ${reason}\nCorrect the permissions or the file type of that path or a folder above it`;
}

const describe = (error: unknown, debug: boolean, look: Look, at?: At) => {
	const message = plain(error, debug, at);
	if (debug) return message;
	if (!(error instanceof CliError || error instanceof UnreadableConcert))
		return hinted(refusedPath(error) ?? unexpected(message), look);
	return hinted(
		message,
		look,
		error instanceof ArgumentError && at ? usageLine(at) : undefined,
	);
};

function printDiagnostics(
	diagnostics: readonly Diagnostic[],
	deps: Deps,
	json: boolean,
	look: Look,
) {
	if (json) deps.stdout(jsonOf({ ok: false, diagnostics }, deps));
	else
		for (const line of renderDiagnostics(diagnostics, look)) deps.stderr(line);
}

// Read as a word, so that no letter of it is taken for a short flag.
const flagsOf = (options: Options, args: readonly string[]) =>
	peek(
		options,
		args.map((a) => (isProse(a) ? "words" : a)),
	);

function report(
	error: unknown,
	deps: Deps,
	args: readonly string[],
	options: Options,
	at?: At,
): number {
	const early = flagsOf(options, args);
	const json = Object.hasOwn(options, "json") && isSet(early, "json");
	const look = stderrLook(deps, early);
	const diagnostics = diagnosticsOf(error);
	if (diagnostics) {
		printDiagnostics(diagnostics, deps, json, look);
		return diagnosedExit(diagnostics);
	}
	const exit = error instanceof CliError ? error.exit : EXIT.failed;
	const debug = isSet(early, "debug");
	if (json)
		deps.stdout(
			jsonOf({ ok: false, error: plain(error, debug, at), exit }, deps),
		);
	else deps.stderr(describe(error, debug, look, at));
	return exit;
}

async function extraHelp(
	command: Command,
	args: readonly string[],
	deps: Deps,
): Promise<string | undefined> {
	try {
		return await command.help?.(args, deps);
	} catch (error) {
		const [why] = messageOf(error).split("\n", 1);
		deps.stderr(`params not shown: ${why}`);
		return undefined;
	}
}

function verbOf(word: string): Verb {
	const verb = VERBS.find((v) => v.name === word || v.alias === word);
	if (verb) return verb;
	const near = closest(
		word,
		VERBS.flatMap((v) => (v.alias ? [v.name, v.alias] : [v.name])),
	);
	const nearest =
		near && VERBS.find((v) => v.name === near || v.alias === near);
	throw usageError(
		`unknown command '${word}'`,
		nearest
			? `Did you mean '${nearest.name}'?`
			: "Pick one of the commands in 'maestro --help'",
	);
}

async function bare(argv: readonly string[], deps: Deps): Promise<number> {
	const common = peek(COMMON, argv);
	if (argv.includes("--version")) deps.stdout(versionLine());
	else if (argv.includes("--data-root"))
		deps.stdout(placesOf(deps.env).dataRoot);
	else if (isSet(common, "help"))
		return withPager(deps, true, (out) => {
			out.stdout(rootHelp(colorOf(deps, common).out, columnsOf(deps)));
			return EXIT.ok;
		});
	else {
		parse(COMMON, argv, "Flags are listed in 'maestro --help'");
		throw usageError(
			"no command given",
			argv.length === 0
				? rootHelp(false)
				: "See 'maestro --help' for the commands",
		);
	}
	return EXIT.ok;
}

function helpArgs(args: readonly string[]): string[] {
	const { first, rest } = splitFirst(COMMON, args);
	return first === undefined ? ["--help", ...rest] : [first, ...rest, "--help"];
}

const pagesFor = ({ pages }: Command, args: readonly string[]) =>
	typeof pages === "function" ? pages(args) : pages === true;

export async function main(
	argv: readonly string[],
	deps: Deps,
): Promise<number> {
	const { first: word, lead, rest } = splitFirst(COMMON, argv);
	const args = [...rest.slice(lead.length), ...lead];
	let options = COMMON;
	let at: At | undefined;
	try {
		if (word === undefined) return await bare(argv, deps);
		if (word === "help") return await main(helpArgs(args), deps);
		const verb = verbOf(word);
		const command = await verb.load();
		options = command.options;
		at = {
			name: verb.name,
			usage: command.usage,
			examples: command.examples !== undefined,
		};
		const common = flagsOf(COMMON, argv);
		if (isSet(common, "help")) {
			const { out } = colorOf(deps, common);
			const extra = await extraHelp(command, args, deps);
			return await withPager(deps, true, (paged) => {
				const form = command.formOptions?.(args);
				paged.stdout(
					helpOf(command, verb.summary, extra, out, form, columnsOf(deps)),
				);
				return EXIT.ok;
			});
		}
		return await withPager(
			deps,
			pagesFor(command, args) && !isSet(common, "json"),
			(paged) => command.execute(args, paged),
		);
	} catch (error) {
		return report(error, deps, args, options, at);
	}
}
