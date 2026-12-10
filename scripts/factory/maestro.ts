import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { linesOf } from "@maestro/classics";
import { isJson, type Json } from "../../.maestro/json";
import { unresolvedOf } from "./route";

/**
 * How many of a milestone's newest concerts of one kind the tick reads: a kind runs one at a time, so its newest
 * settle is among them.
 */
const WINDOW = 20;
/** How much of a check's output its `tail` keeps, in characters. */
const CHECK_TAIL = 2000;
/** The slice's fix agent, one instance per fix round, directly or under `fix_until_clean`'s scope. */
const FIX_NODE = /^(.*\/)?fixes\/fix$/;
/** What the instances of one review round are named under. */
const REVIEW_ROUND = "tiered_review/";
/** An expansion in an instance's name, as `[0]` or `[deep-lens]`. */
const EXPANSION = /\[[^\]]*\]/g;
/** The slice's tester, whose `map` output holds the tests: beside the builder, and as earlier concerts named it. */
const TESTER_NODES = [
	"build/tester",
	"build/test_first/tester",
	"tested/tester",
	"tester",
];

export type Concert = {
	id: string;
	status: string;
	pack: string;
	composition: string;
	tour?: string;
	/** When it started, in milliseconds. */
	startedAt?: number;
	/** The commit its lane is cut from: its `target.base` as `config <id> --json` reads it, when set. */
	base?: string;
	/** When it settled, in milliseconds; absent while it runs. */
	settledAt?: number;
};
export type Result = {
	status: string;
	reason?: string;
	outputs: Record<string, unknown>;
};
/**
 * What one slice concert spent: its run time and tokens by kind, reasoning tokens counted in `output`, its fix rounds,
 * and whether it was an encore of another concert.
 */
export type Spend = {
	short: string;
	elapsedMs: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	fixes: number;
	encore: boolean;
};
/**
 * What a settled concert's agents reported, their obstacles, lessons and sightings: `upheld` is the body of the upheld
 * findings the concert returned, if any.
 */
export type Report = {
	obstacles: string[];
	lessons: string[];
	sightings: Sighting[];
	upheld?: string;
	/** Whether the slice's PR opens as a draft, and the notice at the top of its body that says why. */
	draft?: boolean;
	notice?: string;
	/** How many lenses the slice's last review delivered. */
	delivered?: number;
	/** The tier the slice's last review measured, when its result names one. */
	tier?: string;
	/** The PR body the publish's writer wrote. */
	pr?: string;
	/** The directory of transcript pictures and diffs the publish drew, when the concert has one. */
	seen?: string;
	/** The directory holding the `guards.json` the publish wrote, when the concert has one. */
	guards?: string;
	/** The directory of the prover's result files and script, when the concert has one. */
	proof?: string;
	/**
	 * What a slice leaves for its publish: the paths of its `spec`, `upheld` and last `review` files, the last empty
	 * when none ruled, and the builder's `brief` as JSON when it gave one. Absent when the concert left no spec.
	 */
	built?: { spec: string; upheld: string; review?: string; brief?: string };
	/** The last review, as its consolidator ruled it, and for a review concert the findings it upheld. */
	review?: string;
	/** The paths the slice's change touches, when its result names them. */
	touched?: string[];
	/** The lines the slice's changeset adds per path, read from the `changeset` on disk; absent when none is. */
	added?: Record<string, number>;
	/** The agents of the last review round, none when the concert ran no review. */
	reviewers?: Reviewer[];
	blocking?: string[];
	/** What the tester's map holds, when the concert's tester wrote one. */
	tests?: { pinned: number; deferred: number; untestable: number };
};

/**
 * An agent of a review round: its instance name within the round with no expansions, its harness, model and thinking
 * level, how it settled, and why when it did not settle ok. A lens that raises findings settles `rejected`.
 */
export type Reviewer = {
	name: string;
	runtime: string;
	status: string;
	reason?: string;
};

/** A defect an agent saw outside its task: `cites` is the rule or behaviour it breaches. */
export type Sighting = { path: string; cites: string; text: string };

/**
 * How a landing check concert settled: `ok` with whether its changeset holds a patch; `rejected` with the `tail` of its
 * check output, else its reason; `failed` with why, whatever else it settled.
 */
export type Check =
	| { status: "ok"; patch: boolean }
	| { status: "rejected"; tail: string }
	| { status: "failed"; reason: string };

/** maestro as the tick sees it, through its `--json` documents. */
export type Maestro = {
	/**
	 * The newest `limit` concerts on `tour` and the tours under it, newest first; `limit` defaults to the tick's window,
	 * and `kind` keeps only the concerts of that pack and composition.
	 */
	concerts(
		tour: string,
		limit?: number,
		kind?: { pack: string; composition: string },
	): Promise<Concert[]>;
	/** Every running concert on every tour, with no `base`. */
	running(): Promise<Concert[]>;
	result(id: string): Promise<Result>;
	/**
	 * Starts `maestro <args>` in the background and returns its concert's id; what it printed is written to `log`,
	 * when given. It runs in `cwd`, else in the tick's own directory.
	 * @throws Error with maestro's refusal when it does not start.
	 */
	start(args: string[], log?: string, cwd?: string): Promise<string>;
	report(id: string): Promise<Report>;
	/** The settle of landing check concert `id`, waiting for it while it runs. */
	check(id: string): Promise<Check>;
	/** What concert `id` spent. */
	spend(id: string): Promise<Spend>;
	/** Whether maestro's record still holds concert `id`, which `maestro prune` may have deleted. */
	has(id: string): Promise<boolean>;
	/**
	 * The `.maestro/` directory concert `id`'s tree holds its composition in, which an encore of it reopens.
	 * @throws Error when maestro's record of it names none.
	 */
	tree(id: string): Promise<string>;
	/**
	 * Applies concert `id`'s changeset to the checkout at `dir`, staged; `conflicted` when it leaves unmerged paths
	 * there, which `maestro cs apply` reports by exit 3.
	 * @throws Error with maestro's message when it does not apply otherwise.
	 */
	apply(id: string, dir: string): Promise<"applied" | "conflicted">;
	/** The directory of concert `id`'s `changeset` output, when it left one on disk. */
	changeset(id: string): Promise<string | undefined>;
	/** How many `apply` steps of restack concert `id` settled rejected: a commit that conflicted with its base. */
	rejected(id: string): Promise<number>;
};

function str(o: Json, key: string): string {
	const v = o[key];
	if (typeof v !== "string") throw new Error(`maestro: ${key} is not a string`);
	return v;
}

const concertOf = (o: unknown): Concert => {
	if (!isJson(o)) throw new Error("maestro: a concert is not an object");
	return {
		id: str(o, "id"),
		status: str(o, "status"),
		pack: str(o, "pack"),
		composition: str(o, "composition"),
		tour: typeof o.tour === "string" ? o.tour : undefined,
		startedAt: typeof o.startedAt === "number" ? o.startedAt : undefined,
		settledAt: typeof o.settledAt === "number" ? o.settledAt : undefined,
	};
};

/**
 * The `target.base` concert `id` is cut from, as `config <id> --json` reads it; undefined when its value is unset or
 * empty, or its record cannot be read.
 */
async function baseOf(bin: string, id: string): Promise<string | undefined> {
	// A record that cannot be read leaves the base unknown rather than failing the whole listing.
	const doc = await json(bin, ["config", id]).catch(() => undefined);
	if (!isJson(doc) || !Array.isArray(doc.values)) return undefined;
	const row = doc.values.filter(isJson).find((r) => r.key === "target.base");
	const value = row?.value;
	return typeof value === "string" && value !== "" ? value : undefined;
}

function resultOf(doc: unknown): Result {
	if (!isJson(doc)) throw new Error("maestro: the result is not an object");
	return {
		status: str(doc, "status"),
		reason: typeof doc.reason === "string" ? doc.reason : undefined,
		outputs: isJson(doc.outputs) ? doc.outputs : {},
	};
}

const strings = (v: unknown) =>
	Array.isArray(v) ? v.filter((s) => typeof s === "string") : [];

/** Each report's `key` entries. */
const entriesOf = (reports: readonly Json[], key: string) =>
	reports.flatMap((r) => strings(r[key]));

const isSighting = (v: unknown): v is Sighting =>
	isJson(v) &&
	typeof v.path === "string" &&
	typeof v.cites === "string" &&
	typeof v.text === "string";

/** Each report's well-formed sightings. */
const sightingsOf = (reports: readonly Json[]): Sighting[] =>
	reports.flatMap((r) =>
		Array.isArray(r.sightings)
			? r.sightings
					.filter(isSighting)
					.map(({ path, cites, text }) => ({ path, cites, text }))
			: [],
	);

const metric = (metrics: unknown, name: string) => {
	const value = isJson(metrics) ? metrics[name] : undefined;
	return typeof value === "number" ? value : 0;
};

/** The spend of an `ls <concert> --json` document. */
function spendOf(doc: unknown): Spend {
	if (!isJson(doc)) throw new Error("maestro ls: not an object");
	return {
		short: str(doc, "short"),
		elapsedMs: typeof doc.elapsedMs === "number" ? doc.elapsedMs : 0,
		input: metric(doc.metrics, "tokens_in"),
		output: metric(doc.metrics, "tokens_out"),
		cacheRead: metric(doc.metrics, "tokens_cache_read"),
		cacheWrite: metric(doc.metrics, "tokens_cache_write"),
		fixes: instancesOf(doc).filter(
			(i) => typeof i.node === "string" && FIX_NODE.test(i.node),
		).length,
		encore: typeof doc.encoreOf === "string",
	};
}

/** The restack composition's apply nodes, which settle rejected on a conflict. */
const APPLY_NODE = /(^|\/)apply$/;

/** The `instances` of an `ls <concert> --json` document. */
const instancesOf = (doc: Json) =>
	Array.isArray(doc.instances) ? doc.instances.filter(isJson) : [];

const started = (i: Json) =>
	typeof i.startedAt === "number" ? i.startedAt : 0;

/** The agents of the review round that started last among the `instances` of an `ls <concert> --json` document. */
function reviewersOf(instances: readonly Json[]): Reviewer[] {
	const named = instances.filter(
		(i): i is Json & { name: string } =>
			typeof i.name === "string" && i.name.includes(REVIEW_ROUND),
	);
	const latest = named.toSorted((a, b) => started(a) - started(b)).at(-1);
	if (!latest) return [];
	const round = latest.name.slice(
		0,
		latest.name.lastIndexOf(REVIEW_ROUND) + REVIEW_ROUND.length,
	);
	return named
		.filter((i) => i.name.startsWith(round) && typeof i.harness === "string")
		.map((i) => ({
			name: i.name.slice(round.length).replace(EXPANSION, ""),
			runtime: [i.harness, i.model, i.thinking]
				.filter((part) => typeof part === "string")
				.join(" · "),
			status: String(i.status),
			...(typeof i.reason === "string" && { reason: i.reason }),
		}));
}

const count = (list: unknown) => (Array.isArray(list) ? list.length : 0);

/** The sizes of the tester's `map` reply, from the agents' `ls <concert> <instance> --json` documents. */
function testsOf(agents: readonly Json[]): Report["tests"] {
	const out = agents.find(
		(i) => typeof i.node === "string" && TESTER_NODES.includes(i.node),
	)?.outputs;
	const map = isJson(out) ? out.map : undefined;
	if (!isJson(map)) return undefined;
	return {
		pinned: count(map.pinned),
		deferred: count(map.deferred),
		untestable: count(map.untestable),
	};
}

/** Output `name` of a `wait <concert> --json` document, as it is. */
const outputOf = (doc: unknown, name: string) =>
	isJson(doc) && isJson(doc.outputs) ? doc.outputs[name] : undefined;

/** The path of output `name` of a `wait <concert> --json` document, under the concert's `artifacts`, when it exists. */
function outputPath(doc: unknown, name: string): string | undefined {
	if (!isJson(doc) || typeof doc.artifacts !== "string") return undefined;
	const output = isJson(doc.outputs) ? doc.outputs[name] : undefined;
	if (!isJson(output) || typeof output.path !== "string") return undefined;
	const path = join(doc.artifacts, output.path);
	return existsSync(path) ? path : undefined;
}

const isPatch = (file: string) => file.endsWith(".patch");

/** The lines per path the `changeset` output of a `wait <concert> --json` document adds, when it is on disk. */
function addedOf(doc: unknown): Record<string, number> | undefined {
	const dir = outputPath(doc, "changeset");
	if (!dir) return undefined;
	return Object.fromEntries(
		[...linesOf(dir)].map(([path, { added }]) => [path, added]),
	);
}

/** The text of output `name` of a `wait <concert> --json` document, trimmed. */
const outputText = (doc: unknown, name: string) => {
	const path = outputPath(doc, name);
	return path && readFileSync(path, "utf8").trim();
};

/** The body of the `upheld` output of a `wait <concert> --json` document, under its heading. */
const upheldOf = (doc: unknown) =>
	outputText(doc, "upheld")
		?.replace(/^# .*\n/, "")
		.trim();

/** The `draft` output of a `wait <concert> --json` document; a concert from before it existed is a draft when it upheld findings. */
function draftOf(doc: unknown, upheld?: string) {
	const draft = outputOf(doc, "draft");
	return typeof draft === "boolean"
		? draft
		: unresolvedOf(upheld) !== undefined;
}

/** The `delivered` output of a `wait <concert> --json` document, when it has one. */
function deliveredOf(doc: unknown) {
	const delivered = outputOf(doc, "delivered");
	return typeof delivered === "number" && Number.isInteger(delivered)
		? delivered
		: undefined;
}

/** The `tier` output of a `wait <concert> --json` document, when it has one. */
function tierOf(doc: unknown) {
	const tier = outputOf(doc, "tier");
	return typeof tier === "string" ? tier : undefined;
}

/** The `touched` output of a `wait <concert> --json` document, when it has one. */
function touchedOf(doc: unknown) {
	const touched = outputOf(doc, "touched");
	return Array.isArray(touched) ? strings(touched) : undefined;
}

/** What the `wait <concert> --json` document of a slice leaves for its publish, when it left a spec and the upheld findings. */
function builtOf(doc: unknown): Report["built"] {
	const spec = outputPath(doc, "spec");
	const upheld = outputPath(doc, "upheld");
	if (!spec || !upheld) return undefined;
	const brief = outputOf(doc, "brief");
	return {
		spec,
		upheld,
		review: outputText(doc, "review") ? outputPath(doc, "review") : undefined,
		brief: brief === undefined ? undefined : JSON.stringify(brief),
	};
}

/** The writer's PR body in the `pr` output of a `wait <concert> --json` document, when it wrote one. */
const prOf = (doc: unknown) => outputText(doc, "pr") || undefined;

/** The findings the `upheld` output of a review's `wait <concert> --json` document holds, as `<where>: <issue>` lines. */
function blockingOf(doc: unknown) {
	const upheld = outputOf(doc, "upheld");
	if (!Array.isArray(upheld)) return undefined;
	return upheld
		.filter(isJson)
		.map((f) => `${String(f.where)}: ${String(f.issue)}`);
}

/** What a perform that started no concert printed: its error, else its refusal's diagnostics, one per line. */
function refusal(doc: unknown): string {
	if (isJson(doc) && typeof doc.error === "string") return doc.error;
	const diagnostics =
		isJson(doc) && Array.isArray(doc.diagnostics) ? doc.diagnostics : [];
	return diagnostics
		.filter(isJson)
		.map(
			(d) =>
				`${d.code}: ${d.message}${typeof d.hint === "string" ? `\n  ${d.hint}` : ""}`,
		)
		.join("\n");
}

/**
 * Runs `bin <args>` and returns its exit code, one of `codes`.
 * @throws Error with its stderr when it exits with another.
 */
async function run(bin: string, args: string[], codes: number[] = [0]) {
	const child = Bun.spawn([bin, ...args], { stdout: "ignore", stderr: "pipe" });
	const [err, code] = await Promise.all([
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (!codes.includes(code))
		throw new Error(
			`maestro ${args.slice(0, 2).join(" ")}: ${err.trim() || `exit ${code}`}`,
		);
	return code;
}

/** The exit code of `maestro cs apply` that leaves unmerged paths in the checkout. */
const APPLY_CONFLICT = 3;

/**
 * The `--json` document `bin <args>` prints in `cwd`, the process's own when unset, whatever its exit code, since
 * `wait` exits with the concert's; its stdout, then its stderr, are written to `log` when given.
 * @throws Error with its stderr when it prints none.
 */
async function json(
	bin: string,
	args: string[],
	log?: string,
	cwd?: string,
): Promise<unknown> {
	const child = Bun.spawn([bin, ...args, "--json"], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (log) writeFileSync(log, out + err);
	try {
		return JSON.parse(out);
	} catch {
		throw new Error(`maestro ${args[0]}: ${err.trim() || "no JSON document"}`);
	}
}

/** Whether a step row of `ls <concert> --json` is one `report` reads in full: an agent that left notes, or the tester. */
const isRead = (i: Json) =>
	typeof i.harness === "string" &&
	typeof i.name === "string" &&
	(isJson(i.notes) ||
		(typeof i.node === "string" && TESTER_NODES.includes(i.node)));

/**
 * The `ls <concert> <instance> --json` document of each step `isRead` picks from `doc`. A report's obstacles, lessons and
 * sightings show as its row's notes, so one read per agent would cost a process for each agent that left nothing.
 */
const agentsOf = (bin: string, id: string, doc: Json) =>
	Promise.all(
		instancesOf(doc)
			.filter(isRead)
			.map((i) => json(bin, ["ls", id, String(i.name)])),
	).then((docs) => docs.filter(isJson));

const IDENT = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const BUILD = "[0-9A-Za-z-]+";
/** `maestro <semver>` as `--version` prints it: a strict SemVer 2 version, build metadata allowed. */
const VERSION_LINE = new RegExp(
	`^maestro ((?:0|[1-9]\\d*)(?:\\.(?:0|[1-9]\\d*)){2}(?:-${IDENT}(?:\\.${IDENT})*)?(?:\\+${BUILD}(?:\\.${BUILD})*)?)(?:\\s|$)`,
);

/** The oldest maestro the tour manager runs on: `config <concert> --json` prints `moduleDir` from this version. */
export const MAESTRO_FLOOR = "0.4.0-rc.2";

/** What `bin --version` printed on each stream, quoted, or `""` when it printed nothing. */
function quoted(out: string, err: string) {
	const texts = [out, err].map((t) => t.trim()).filter(Boolean);
	return texts.map((t) => JSON.stringify(t)).join(" and ") || '""';
}

/**
 * Whether `found`, a SemVer string, orders before the floor. A number of 16 digits or more is clamped to 15, since
 * Bun's parser throws past 64 bits and the floor's numbers are far below either.
 */
function olderThanFloor(found: string) {
	return (
		Bun.semver.order(found.replace(/\d{16,}/g, "9".repeat(15)), MAESTRO_FLOOR) <
		0
	);
}

/**
 * Refuses a `bin` whose `--version` is older than {@link MAESTRO_FLOOR}.
 * @throws Error naming the fix when it is older, when `bin` cannot run, or quoting what `bin --version` printed when
 * that is no version.
 */
export async function checkMaestroVersion(bin = "maestro") {
	let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		child = Bun.spawn([bin, "--version"], { stdout: "pipe", stderr: "pipe" });
	} catch {
		throw new Error(
			`cannot run ${bin} --version; install maestro and put it on PATH`,
		);
	}
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const printed = quoted(out, err);
	if (code !== 0)
		throw new Error(
			`${bin} --version exited ${code} and printed ${printed}; reinstall maestro`,
		);
	const found = VERSION_LINE.exec(out)?.[1];
	if (!found)
		throw new Error(
			`${bin} --version printed ${printed}, not a maestro version; reinstall maestro`,
		);
	if (olderThanFloor(found))
		throw new Error(
			`maestro ${found} is older than ${MAESTRO_FLOOR}, which the tour manager needs; install a newer maestro`,
		);
}

/**
 * The rows of an `ls --json` list.
 * @throws Error with maestro's own message when it answered with an error document, else that it is not a list.
 */
function listOf(doc: unknown): unknown[] {
	if (Array.isArray(doc)) return doc;
	const error = isJson(doc) ? doc.error : undefined;
	throw new Error(typeof error === "string" ? error : "maestro ls: not a list");
}

export function maestro(bin = "maestro"): Maestro {
	return {
		concerts: async (tour, limit = WINDOW, kind) => {
			const rows = await json(bin, [
				"ls",
				"--tour",
				tour,
				"--limit",
				`${limit}`,
				...(kind ? ["--composition", `${kind.pack}.${kind.composition}`] : []),
			]);
			const list = listOf(rows);
			return Promise.all(
				list.map(async (row) => {
					const concert = concertOf(row);
					return { ...concert, base: await baseOf(bin, concert.id) };
				}),
			);
		},
		running: async () => {
			const rows = await json(bin, ["ls", "--status", "running", "--all"]);
			return listOf(rows).map(concertOf);
		},
		result: async (id) => resultOf(await json(bin, ["wait", id])),
		report: async (id) => {
			const [doc, result] = await Promise.all([
				json(bin, ["ls", id]),
				json(bin, ["wait", id]),
			]);
			if (!isJson(doc)) throw new Error("maestro ls: not an object");
			const agents = await agentsOf(bin, id, doc);
			const reports = agents.flatMap((a) =>
				isJson(a.report) ? [a.report] : [],
			);
			const upheld = upheldOf(result);
			return {
				obstacles: entriesOf(reports, "obstacles"),
				lessons: entriesOf(reports, "lessons"),
				sightings: sightingsOf(reports),
				upheld,
				draft: draftOf(result, upheld),
				delivered: deliveredOf(result),
				tier: tierOf(result),
				notice: outputText(result, "notice") || undefined,
				pr: prOf(result),
				seen: outputPath(result, "seen"),
				guards: outputPath(result, "guards"),
				proof: outputPath(result, "proof"),
				built: builtOf(result),
				review: outputText(result, "review"),
				reviewers: reviewersOf(instancesOf(doc)),
				touched: touchedOf(result),
				added: addedOf(result),
				blocking: blockingOf(result),
				tests: testsOf(agents),
			};
		},
		check: async (id) => {
			const doc = await json(bin, ["wait", id]);
			const { status, reason } = resultOf(doc);
			if (status === "ok") {
				const changes = outputPath(doc, "changeset");
				return {
					status,
					patch: changes !== undefined && readdirSync(changes).some(isPatch),
				};
			}
			if (status === "rejected") {
				const logs = outputText(doc, "logs") ?? "";
				return { status, tail: logs.slice(-CHECK_TAIL) || reason || "" };
			}
			return { status: "failed", reason: reason || `settled ${status}` };
		},
		spend: async (id) => spendOf(await json(bin, ["ls", id])),
		rejected: async (id) => {
			const doc = await json(bin, ["ls", id]);
			if (!isJson(doc) || !Array.isArray(doc.instances))
				throw new Error(
					`maestro ls ${id}: ${refusal(doc) || "its listing holds no instances"}`,
				);
			return instancesOf(doc).filter(
				(i) =>
					i.status === "rejected" &&
					typeof i.node === "string" &&
					APPLY_NODE.test(i.node),
			).length;
		},
		has: async (id) => {
			const doc = await json(bin, ["ls", id]);
			return !(isJson(doc) && doc.ok === false);
		},
		tree: async (id) => {
			const doc = await json(bin, ["config", id]);
			if (!isJson(doc) || typeof doc.moduleDir !== "string")
				throw new Error(
					`maestro config ${id}: ${refusal(doc) || "its record names no tree"}`,
				);
			return doc.moduleDir;
		},
		apply: async (id, dir) =>
			(await run(bin, ["cs", "apply", id, "-C", dir], [0, APPLY_CONFLICT])) ===
			0
				? "applied"
				: "conflicted",
		changeset: async (id) =>
			outputPath(await json(bin, ["wait", id]), "changeset"),
		start: async (args, log, cwd) => {
			const doc = await json(bin, [...args, "--detach"], log, cwd);
			if (isJson(doc) && typeof doc.id === "string") return doc.id;
			throw new Error(`maestro ${args[0]}:\n${refusal(doc)}`);
		},
	};
}
