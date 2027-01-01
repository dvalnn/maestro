import { spawn } from "node:child_process";
import {
	closeSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	type Concert,
	type ConcertRecord,
	type ConcertResult,
	perform as conduct,
	edited,
	type InstanceRecord,
	keptOf,
	type Opening,
	type Records,
	type Step,
	Unencorable,
	under,
	unresumable,
} from "@maestro/core/perform";
import {
	type GraphIndex,
	type Ir,
	indexGraph,
	MS_PER_UNIT,
	mapWorkers,
} from "@maestro/ir";
import { hintLine, shortIds } from "@maestro/render-text/live";
import { STDLIB_HASH, STDLIB_MODULE } from "@maestro/sdk/loader";
import { changesOf } from "./changeset";
import {
	COMMON,
	type Colors,
	type Command,
	colorOf,
	type Deps,
	flagsEnd,
	isProse,
	isSet,
	type Options,
	only,
	parse,
	peek,
	splitFirst,
	stderrLook,
	textOf,
	textsOf,
	type Values,
	warn,
	without,
} from "./command";
import { type Overrides, requireNoRetentionPack } from "./config";
import {
	askedEncore,
	type Improvement,
	onOf,
	onOlderFiles,
	typesTarget,
} from "./encore";
import {
	ArgumentError,
	concertDoc,
	EXIT,
	encoreRefused,
	exitOf,
	failure,
	jsonOf,
	NAME_CONCERT,
	parseTour,
	printClosing,
	renderDiagnostics,
	resolveInstanceName,
	resultDoc,
	resumeRefused,
	usageError,
} from "./output";
import {
	compositionHelp,
	ENCORE_FLAGS,
	PERFORM_FLAGS,
	type Prepared,
	preflight,
	prepare,
	type Reading,
	requireNoParamFiles,
	resumable,
	targetOf,
} from "./prepare";
import { applyUserRule } from "./prune";
import {
	artifactsOf,
	concertOf,
	type Located,
	openSession,
	overridesOf,
	recordedSession,
	type Session,
	withLocated,
	withRecord,
} from "./session";
import { stoppable } from "./signals";
import { drawLiveBlock } from "./watch";

const TOUR_VARIABLE = "MAESTRO_TOUR";

const PERFORM_OPTIONS = { ...COMMON, ...PERFORM_FLAGS } as const;
// Resume and encore compose their concert's snapshot, so they take `-c`, layered over it, but no `--preset` (ADR 0019).
const RECORDED_OPTIONS = without(COMMON, "preset");
const RESUME_OPTIONS = {
	...RECORDED_OPTIONS,
	from: {
		type: "string",
		arg: "step",
		desc: "Run this step again too, and all that reads from it",
	},
	detach: PERFORM_FLAGS.detach,
} as const;
const ENCORE_OPTIONS = {
	...RECORDED_OPTIONS,
	...ENCORE_FLAGS,
	...PERFORM_FLAGS,
} as const;

const DETACH = "--detach";
const NO_DETACH = "--no-detach";
const DETACH_NONCE = "MAESTRO_DETACH_NONCE";
const DETACH_POLL_MS = 50;
const DETACH_TIMEOUT_MS = 2 * MS_PER_UNIT.m;

function spawnSession(
	deps: Deps,
	argv: readonly string[],
	out: string,
	err: string,
	env: Deps["env"],
) {
	const fds = [openSync(out, "w"), openSync(err, "w")] as const;
	const [executable = "", ...rest] = argv;
	try {
		return spawn(executable, rest, {
			cwd: deps.cwd,
			env,
			detached: true,
			stdio: ["ignore", ...fds],
		});
	} finally {
		for (const fd of fds) closeSync(fd);
	}
}

// Each `--detach` that `peek` reads must go, or the background run would detach again.
function backgroundArgs(options: Options, args: readonly string[]): string[] {
	// In first place no flag can take it for a value, and the composition must come first.
	const own = args[0] === DETACH ? args.slice(1) : args;
	const end = flagsEnd(options, own);
	// Dropped, it would let the flag before it take the next word as its value.
	return own.map((a, i) => (a === DETACH && i < end ? NO_DETACH : a));
}

async function detached(
	deps: Deps,
	command: string,
	args: readonly string[],
): Promise<
	{ id: string; before: Buffer } | { exit: number; out: Buffer; err: Buffer }
> {
	const dir = mkdtempSync(join(tmpdir(), "maestro-detach-"));
	const out = join(dir, "out");
	const err = join(dir, "err");
	try {
		const argv = [...deps.selfCommand, command, ...args];
		const nonce = crypto.randomUUID();
		// Only the parent knows the nonce, so no pre-flight output can pass for the announcement.
		const announced = new RegExp(`^${nonce} concert (\\S+)\n`, "m");
		const run = spawnSession(deps, argv, out, err, {
			...deps.env,
			[DETACH_NONCE]: nonce,
		});
		let exit: number | undefined;
		let failed: Error | undefined;
		run.once("exit", (code) => {
			exit = code ?? EXIT.failed;
		});
		run.once("error", (error) => {
			failed = error;
		});
		for (let waited = 0; waited < DETACH_TIMEOUT_MS; waited += DETACH_POLL_MS) {
			// Taken before reading, so a run that announced and exited is never taken for one that refused.
			const ended = exit;
			if (failed) throw failed;
			const written = readFileSync(err);
			const found = announced.exec(written.toString("latin1"));
			if (found?.[1]) {
				run.unref();
				// latin1 maps one byte to one character, so the match index is a byte offset.
				return { id: found[1], before: written.subarray(0, found.index) };
			}
			if (ended !== undefined)
				return {
					exit: ended,
					out: readFileSync(out),
					err: written,
				};
			await Bun.sleep(DETACH_POLL_MS);
		}
		run.kill();
		throw failure(
			`${command} started no concert within ${DETACH_TIMEOUT_MS / MS_PER_UNIT.m}m, so it was stopped`,
			"Run it without --detach to see where it stops",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function detach(
	deps: Deps,
	command: string,
	args: readonly string[],
	options: Options,
	values: Values,
): Promise<number> {
	const json = isSet(values, "json");
	const started = await detached(deps, command, backgroundArgs(options, args));
	if ("exit" in started) {
		if (started.out.length > 0) deps.stdoutBytes(started.out);
		if (started.err.length > 0) deps.stderrBytes(started.err);
		return started.exit;
	}
	if (started.before.length > 0) deps.stderrBytes(started.before);
	deps.stdout(
		json ? jsonOf(resultDoc(started.id, undefined), deps) : started.id,
	);
	if (deps.stderrTerminal && !json)
		await followHint(deps, started.id, colorOf(deps, values).err);
	return EXIT.ok;
}

async function followHint(deps: Deps, id: string, color: boolean) {
	await withLocated(deps, async (_located, store) => {
		deps.stderr(
			hintLine(
				`Follow it: maestro watch ${shortIds(store.ids()).label(id, false)}`,
				color,
			),
		);
	});
}

type Start = {
	session: Session;
	prepared: Prepared;
	overrides?: Overrides;
	tour?: string;
	title?: string;
};

type Encored = Start & { improvement: Improvement; resume?: undefined };

type Resumed = Start & Extract<Opening, { resume: string }>;

const tourOf = (values: Values, env: Deps["env"]) => {
	const flag = textOf(values, "tour");
	if (flag !== undefined) return parseTour("--tour", flag);
	const variable = env[TOUR_VARIABLE];
	return variable ? parseTour(TOUR_VARIABLE, variable) : undefined;
};

// Each stdlib reference is keyed on the stdlib this engine embeds (ADR 0008).
const keyedOnStdlib = (prepared: Prepared): Prepared => ({
	...prepared,
	ir: mapWorkers(prepared.ir, (ref) =>
		ref.module === STDLIB_MODULE ? { ...ref, codeHash: STDLIB_HASH } : ref,
	),
});

async function begin(
	session: Session,
	args: readonly string[],
	encored?: Required<Pick<Reading, "recorded" | "replacing">>,
): Promise<Start> {
	const prepared = await prepare(
		session,
		encored
			? {
					verb: "encore",
					options: ENCORE_OPTIONS,
					examples: false,
					...encored,
				}
			: { verb: "perform", options: PERFORM_OPTIONS, examples: false },
		args,
	);
	if (prepared.staged === undefined)
		requireNoParamFiles(prepared.ir, args[0] ?? "");
	return {
		session,
		prepared: keyedOnStdlib(prepared),
		overrides: overridesOf(prepared.values),
		tour: tourOf(prepared.values, session.deps.env),
		title: textOf(prepared.values, "title") || undefined,
	};
}

async function encored(
	located: Located,
	store: Records,
	{ prefix, ...asked }: { prefix: string } & Omit<Improvement, "row">,
	own: readonly string[],
	args: readonly string[],
): Promise<Encored> {
	const row = concertOf(store, prefix);
	requireNoRetentionPack(row);
	const session = await recordedSession(located, store, row, own);
	const start = await begin(session, [targetOf(row), ...args], {
		recorded: session.params ?? {},
		replacing: session.replacing,
	});
	return {
		...start,
		improvement: { row, ...asked },
		overrides: overriding(row, own),
	};
}

const overriding = (row: ConcertRecord, own: readonly string[]) => ({
	presets: row.presets,
	config: [...(row.config ?? []), ...own],
});

async function restart(
	located: Located,
	store: Records,
	prefix: string,
	values: Values,
): Promise<Resumed> {
	const row = concertOf(store, prefix);
	const refused = unresumable(row);
	if (refused) throw resumeRefused(refused);
	requireNoRetentionPack(row);
	const own = textsOf(values, "config");
	const session = await recordedSession(located, store, row, own);
	const text = textOf(values, "from");
	const from = text === undefined ? undefined : stepOf(store, row, text);
	const prepared = keyedOnStdlib(
		await resumable(session, row, values, artifactsOf(session, row.id)),
	);
	if (from && !holds(prepared.ir, from.node))
		throw usageError(
			`the composition no longer has step '${text}'`,
			"Name a step it still has, or leave --from out",
		);
	warnOfEdits(session, store, row, prepared, from);
	const dropStart = typesTarget(prepared.config);
	const start = dropStart ? undefined : store.encore(row.id)?.start;
	await warnOfOlderFiles(session, store, row, prepared, { from, start });
	return {
		session,
		prepared,
		resume: row.id,
		from,
		dropStart,
		overrides: overriding(row, own),
	};
}

// Names what an edit runs again, and the kept steps it does not reach, before any spend.
function warnOfEdits(
	{ deps }: Session,
	store: Records,
	{ id, ir: before }: ConcertRecord,
	{ ir, values }: Prepared,
	from: Step | undefined,
) {
	const attempt = store.attempt(id);
	const [index, old] = [indexGraph(ir), indexGraph(before)];
	const kept = keptOf(ir, attempt, from).instances;
	const names = (instances: readonly InstanceRecord[]) =>
		[...new Set(instances.map((i) => i.node))].join(", ");
	const again = names(
		keptOf(before, attempt, from).instances.filter(
			(i) => !kept.includes(i) && holds(ir, i.node),
		),
	);
	const { changed = [], rest = [] } = Object.groupBy(kept, (i) =>
		edited(index, old, i.node) ? "changed" : "rest",
	);
	const same = names(changed);
	const code = names(rest.filter((i) => codeOf(index, i) !== codeOf(old, i)));
	const lines = [
		again && `runs again: ${again}`,
		same && `kept from before the edit: ${same}`,
		code && `kept, though its code may have changed: ${code}`,
	].filter((line) => line !== undefined && line !== "");
	const hint =
		same || code
			? "To run a kept step again, name it with --from <step>"
			: undefined;
	if (lines.length > 0)
		warn(deps, values, `composition changed since concert ${id}`, {
			lines,
			hint,
		});
}

// Names the kept steps whose work an edit to the target does not reach, before any spend.
async function warnOfOlderFiles(
	session: Session,
	store: Records,
	{ id, ir }: ConcertRecord,
	prepared: Prepared,
	{ from, start }: { from: Step | undefined; start: unknown },
) {
	const { instances: kept } = keptOf(prepared.ir, store.attempt(id), from);
	const steps = await onOlderFiles(
		session,
		{ ir, config: prepared.config },
		{ concert: id, kept, start },
	);
	if (steps.length === 0) return;
	const label = shortIds(store.ids()).label(id, false);
	const [step, whose, again] =
		steps.length === 1
			? [steps[0], `${steps[0]} and the steps that use its work`, "it again"]
			: ["<step>", "these and the steps that use their work", "one again"];
	warn(
		session.deps,
		prepared.values,
		`files changed after ${steps.join(", ")} ran`,
		{
			lines: [`${whose} still have the old files`],
			hint: `To use the new files, run ${again}: maestro resume ${label} --from ${step}`,
		},
	);
}

const holds = (ir: Ir, step: string) =>
	ir.nodes.some((n) => n.id === step || n.id.startsWith(`${step}/`));

// The code of its node, and of each group around it that names its items by a key function.
const codeOf = ({ nodes, groupsOf }: GraphIndex, { node }: InstanceRecord) =>
	[node, ...groupsOf(node)]
		.map((id) => {
			const found = nodes.get(id);
			if (found?.kind === "code") return found.worker.codeHash;
			return found && "key" in found ? found.key?.codeHash : undefined;
		})
		.join();

function stepOf(store: Records, { id, ir }: ConcertRecord, text: string): Step {
	const graph = indexGraph(ir);
	const instances = store.instances(id);
	const exact = graph.parseSelector(text);
	if (exact && under(instances, exact).length > 0) return exact;
	const names = instances.map((i) => graph.instanceName(i));
	const name = resolveInstanceName(text, names, id);
	return graph.parseSelector(name) ?? { node: name, keys: [] };
}

function settled(concert: Concert, after: () => Promise<void>) {
	return stoppable(["SIGINT", "SIGTERM"], async (signal) => {
		signal.addEventListener("abort", () => void concert.cancel());
		try {
			return await concert.done;
		} finally {
			// Within `stoppable`, so a first signal while it waits still counts.
			await after();
		}
	});
}

async function report(
	session: Session,
	store: Records,
	json: boolean,
	color: Colors,
	id: string,
	{ result, stopped }: { result: ConcertResult; stopped?: number },
	before?: ConcertResult,
): Promise<number> {
	const { deps } = session;
	const label = () => shortIds(store.ids()).label(id, false);
	if (json)
		deps.stdout(
			jsonOf(concertDoc(store, id, result, artifactsOf(session, id)), deps),
		);
	else
		printClosing(deps, store, concertOf(store, id), result, {
			color,
			artifacts: artifactsOf(session, id),
			changes: await changesOf({ session, store }, id),
		});
	if (!json && result.outcome !== "ok" && stoppedAt(before, result))
		deps.stderr(
			hintLine(
				`It stopped at the same step. To go further back: maestro resume ${label()} --from <step>`,
				color.err,
			),
		);
	if (stopped === undefined) return exitOf(result.outcome);
	if (stopped === EXIT.interrupted && !json)
		deps.stderr(hintLine(`Resume it: maestro resume ${label()}`, color.err));
	return stopped;
}

const stoppedAt = (
	before: ConcertResult | undefined,
	{ node, expansion }: ConcertResult,
) =>
	node !== undefined && node === before?.node && expansion === before.expansion;

async function warned({ session, prepared }: Start): Promise<void> {
	const { diagnostics } = await preflight(session, prepared);
	if (isSet(prepared.values, "json")) return;
	const look = stderrLook(session.deps, prepared.values);
	for (const line of renderDiagnostics(diagnostics, look))
		session.deps.stderr(line);
}

async function conducted(
	{ session, prepared, ...start }: Start,
	store: Records,
	json: boolean,
	opening: Opening,
): Promise<number> {
	const { deps } = session;
	const color = colorOf(deps, prepared.values);
	const before =
		opening.resume === undefined ? undefined : store.result(opening.resume);
	const concert = await conduct({
		hosts: deps.hosts,
		config: prepared.config,
		roots: session.config.roots,
		loadCode: prepared.loader.loadCode,
		recordPath: session.dataPaths.record,
		dir: session.dataPaths.concerts,
		concurrency: session.config.core.concurrency,
		limits: session.config.core.limits,
		ir: prepared.ir,
		...opening,
		stage: prepared.staged,
		workspaceDir: session.config.workspace,
		origin: {
			workspace: session.config.core.workspace,
			moduleDir: prepared.moduleDir,
			file: prepared.file && basename(prepared.file),
			tour: start.tour,
			title: start.title,
			params: prepared.mergedParams,
			...start.overrides,
		},
	}).catch((error) => {
		throw error instanceof Unencorable ? encoreRefused(error) : error;
	});
	const nonce = deps.env[DETACH_NONCE];
	deps.stderr(
		nonce ? `${nonce} concert ${concert.id}` : `concert ${concert.id}`,
	);
	if (deps.stderrTerminal && !json)
		deps.stderr(
			hintLine(
				`Follow it: maestro watch ${shortIds(store.ids()).label(concert.id, false)}`,
				color.err,
			),
		);
	const stopBlock = liveBlock(deps, store, concert.id, color, json);
	const settledConcert = await settled(concert, stopBlock);
	const exit = await report(
		session,
		store,
		json,
		color,
		concert.id,
		settledConcert,
		before,
	);
	if (settledConcert.stopped === undefined)
		await applyUserRule({ session, store, values: prepared.values, json });
	return exit;
}

function liveBlock(
	deps: Deps,
	store: Records,
	id: string,
	color: Colors,
	json: boolean,
): () => Promise<void> {
	const row = store.find(id);
	const terminal = deps.stderrTerminal;
	if (!terminal || json || row === undefined || deps.env.TERM === "dumb")
		return async () => {};
	return drawLiveBlock(deps, store, row, {
		terminal,
		color: color.err,
	});
}

async function inStore(
	deps: Deps,
	json: boolean,
	started: (located: Located, store: Records) => Promise<Encored | Resumed>,
) {
	return withLocated(deps, async (located, store) => {
		const start = await started(located, store);
		await warned(start);
		const opening = await openingOf(start, store, json);
		return conducted(start, store, json, opening);
	});
}

async function openingOf(
	start: Encored | Resumed,
	store: Records,
	json: boolean,
): Promise<Opening> {
	if (start.resume !== undefined) {
		const { resume, from, dropStart } = start;
		return { resume, from, dropStart };
	}
	const { session, prepared, improvement } = start;
	const { encore, startsFrom } = await askedEncore(
		session,
		store,
		prepared,
		improvement,
	);
	if (startsFrom && !json) session.deps.stderr(`Starts from: ${startsFrom}`);
	return { encore };
}

export const perform: Command = {
	usage: "perform <composition> [flags]  (alias: p)",
	arguments: [
		[
			"<composition>",
			"A .ts, .js or .json file, or <pack>.<composition> as 'maestro repertoire' lists it",
		],
	],
	examples: [
		[
			"Perform a pack's composition with one of its params",
			'maestro perform classics.build_then_repair --request "Add a --verbose flag"',
		],
		[
			"Rehearse with the stub preset, which spends nothing",
			'maestro perform .maestro/slice.ts --preset stub --request "Add a --verbose flag"',
		],
		[
			"Put the concert on a tour, with a title",
			'maestro perform classics.build_then_repair --request "Add a --verbose flag" --tour epic.story --title "Verbose flag"',
		],
		[
			"Start it in the background, then wait for it",
			'id=$(maestro perform classics.build_then_repair --request "Add a --verbose flag" --detach) && maestro wait "$id"',
		],
	],
	options: PERFORM_OPTIONS,
	help: compositionHelp,
	async execute(args, deps) {
		const early = peek(PERFORM_OPTIONS, args);
		if (isSet(early, "detach"))
			return detach(deps, "perform", args, PERFORM_OPTIONS, early);
		const session = await openSession(deps, overridesOf(early));
		const start = await begin(session, args);
		await warned(start);
		return withRecord(session, (store) =>
			conducted(start, store, isSet(early, "json"), {}),
		);
	},
};

export const resume: Command = {
	usage: "resume <concert> [flags]  (alias: r)",
	arguments: [["<concert>", "A concert, as 'maestro ls' lists it"]],
	examples: [
		[
			"Resume a failed concert after fixing what failed",
			"maestro resume 7f3c2a",
		],
		[
			"Run a finished step again too, and all that reads from it",
			"maestro resume 7f3c2a --from loop[1]/repair",
		],
		[
			"Resume with -c over the concert's recorded config, and keep it there",
			"maestro resume 7f3c2a -c concurrency=2",
		],
	],
	options: RESUME_OPTIONS,
	async execute(args, deps) {
		const { values, positionals } = parse(
			RESUME_OPTIONS,
			args,
			"Flags are listed in 'maestro resume --help'",
		);
		const prefix = only(positionals, "concert", NAME_CONCERT);
		if (isSet(values, "detach"))
			return detach(deps, "resume", args, RESUME_OPTIONS, values);
		return inStore(deps, isSet(values, "json"), (located, store) =>
			restart(located, store, prefix, values),
		);
	},
};

// The guidance in `args`, whose concert stood at `at`. It may start with a dash, as a list does.
function guided(args: readonly string[], at: number) {
	const next = args[at];
	if (next !== undefined && isProse(next))
		return { words: next.trim(), flags: args.toSpliced(at, 1) };
	const { first, lead, rest } = splitFirst(ENCORE_OPTIONS, args);
	// Behind a param's flag, a word may be that flag's value, so it is not taken for the guidance.
	const known = Object.keys(peek(ENCORE_OPTIONS, lead)).every((name) =>
		Object.hasOwn(ENCORE_OPTIONS, name),
	);
	return { words: known ? first?.trim() : undefined, flags: rest };
}

export const encore: Command = {
	usage: "encore <concert> <guidance> [flags]  (alias: e)",
	arguments: [
		["<concert>", "A concert, as 'maestro ls' lists it"],
		[
			"<guidance>",
			"What to improve, in one quoted argument right after the concert: its agents go on from the earlier result with it",
		],
	],
	examples: [
		[
			"Improve a concert's result, as a new concert",
			'maestro encore 7f3c2a "Simpler, and drop the new flag."',
		],
		[
			"Take the guidance from a file, and change one of its params",
			'maestro encore 7f3c2a "$(cat notes.md)" --request "Add a --quiet flag"',
		],
		[
			"Start from the current commit, without the earlier change",
			'maestro encore 7f3c2a "Try it with a table instead." --on base',
		],
	],
	options: ENCORE_OPTIONS,
	async execute(args, deps) {
		const { first, lead, rest } = splitFirst(ENCORE_OPTIONS, args);
		const prefix = only(
			first === undefined ? [] : [first],
			"concert",
			NAME_CONCERT,
		);
		const { words, flags } = guided(rest, lead.length);
		if (!words)
			throw new ArgumentError(
				"needs guidance",
				"Say what to improve, or start over with 'maestro perform <composition>'",
			);
		const early = peek(ENCORE_OPTIONS, flags);
		const asked = { prefix, words, on: onOf(textOf(early, "on")) };
		if (isSet(early, "detach"))
			return detach(deps, "encore", args, ENCORE_OPTIONS, early);
		return inStore(deps, isSet(early, "json"), (located, store) =>
			encored(located, store, asked, textsOf(early, "config"), flags),
		);
	},
};
