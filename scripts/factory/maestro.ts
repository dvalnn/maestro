import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { linesOf } from "@maestro/classics";
import { tokensOf } from "@maestro/ir";
import { isJson, type Json } from "../../.maestro/json";
import { RISKS, type Risk } from "../../.maestro/triage/risk";
import { unresolvedOf } from "./route";

// The newest concerts of one kind the tick reads: only as many of a kind run at once as it has slots, so its newest
// settles are among them.
const WINDOW = 20;
// How much of a check's output its `tail` keeps, in characters.
const CHECK_TAIL = 2000;
// The slice's fix agent, one instance per fix round, directly or under `fix_until_clean`'s scope.
const FIX_NODE = /^(.*\/)?fixes\/fix$/;
const REVIEW_ROUND = "tiered_review/";
// An expansion in an instance's name, as `[0]` or `[deep-lens]`.
const EXPANSION = /\[[^\]]*\]/g;
// The slice's tester, whose `map` output holds the tests: beside the builder, and as earlier concerts named it.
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
	/** The concert it continues. */
	encoreOf?: string;
	/** When it started, in milliseconds. */
	startedAt?: number;
	/** When it settled, in milliseconds; absent while it runs. */
	settledAt?: number;
	/** Whether it is marked to keep; absent when the installed maestro has no keep mark. */
	keep?: boolean;
	/** Its elapsed time less the time it was held or stopped, where the record splits that out. */
	workMs?: number;
};
export type Result = {
	status: string;
	reason?: string;
	outputs: Record<string, unknown>;
};
/** Reasoning tokens count in `output`. */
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
export type Report = {
	obstacles: string[];
	lessons: string[];
	sightings: Sighting[];
	upheld?: string;
	/** `notice` tops the PR body and says why it is a draft. */
	draft?: boolean;
	notice?: string;
	delivered?: number;
	tier?: string;
	prBody?: string;
	seenDir?: string;
	guardsDir?: string;
	proofDir?: string;
	/** Absent when the concert left no spec. `brief` is the builder's brief as JSON. */
	built?: { spec: string; upheld: string; review?: string; brief?: string };
	review?: string;
	touched?: string[];
	/** The lines the slice's changeset adds per path, read from the `changeset` on disk; absent when none is. */
	added?: Record<string, number>;
	reviewers?: Reviewer[];
	blocking?: string[];
	tests?: { pinned: number; deferred: number; untestable: number };
};

/** `runtime` joins the harness, model and thinking level. A lens that raises findings settles `rejected`. */
export type Reviewer = {
	name: string;
	runtime: string;
	status: string;
	reason?: string;
};

/** `cites` is the rule or behaviour the defect breaches. */
export type Sighting = { path: string; cites: string; text: string };

/** One agent instance of a slice. `tokens` are weighed as `maestro ls` weighs them. */
export type SeatRun = {
	name: string;
	role: "work" | "lens" | "consolidator";
	profile: string;
	model?: string;
	thinking?: string;
	tokens: number;
};

/** A review that ran, as its tally records it. */
export type Review = {
	/** The behaviour lenses that delivered. */
	delivered: number;
	upheld: number;
	/** One entry per lens finding a consolidator ruled on, with the `name` of the lens that raised it. */
	ruled: { lens: string; upheld: boolean }[];
};

export type Slice = {
	/** The risk preset it was performed with. */
	risk?: Risk;
	seats: SeatRun[];
	/** In the order they ran. */
	reviews: Review[];
	fixes: number;
	/** The tokens of attempts a resume replaced. */
	unclaimedTokens: number;
};

export type SliceRead = Slice | "revision" | "untiered";

export type Check =
	| { status: "ok"; patch: boolean }
	| { status: "rejected"; tail: string }
	| { status: "failed"; reason: string };

export type Maestro = {
	/** Includes the tours under `tour`, newest first. `limit` defaults to the tick's window; a rule that needs every concert passes `"all"`. */
	concerts(
		tour: string,
		limit?: number | "all",
		kind?: { pack: string; composition: string },
	): Promise<Concert[]>;
	/** Every concert of one composition on every tour. */
	ofKind(kind: { pack: string; composition: string }): Promise<Concert[]>;
	/** Whether the installed maestro has the keep mark. */
	hasKeep(): Promise<boolean>;
	/**
	 * Marks concert `id` to keep, or takes the mark off.
	 * @throws Error with maestro's message when the mark does not change.
	 */
	keep(id: string, keep: boolean): Promise<void>;
	/** A settled slice; `untiered` when its composition has no tiered review. */
	slice(id: string): Promise<SliceRead>;
	/** Every running concert on every tour. */
	running(): Promise<Concert[]>;
	/** The commit concert `id`'s lane is cut from: its `target.base`, when set and its config can be read. */
	base(id: string): Promise<string | undefined>;
	result(id: string): Promise<Result>;
	/** The path of the page that digest `id` drew; undefined when it drew none. */
	page(id: string): Promise<string | undefined>;
	/**
	 * Returns the concert's id once started, with what maestro printed written to `log`.
	 * @throws Error with maestro's refusal when it does not start.
	 */
	start(args: string[], log?: string, cwd?: string): Promise<string>;
	report(id: string): Promise<Report>;
	/** Waits for the concert while it runs. */
	check(id: string): Promise<Check>;
	spend(id: string): Promise<Spend>;
	/** Whether maestro's record still holds concert `id`, which `maestro prune` may have deleted. */
	has(id: string): Promise<boolean>;
	/** Whether a process that performs on exactly `tour` is alive, its concert recorded or not. */
	isPerforming(tour: string): Promise<boolean>;
	/**
	 * The `.maestro/` directory of concert `id`'s tree, which an encore of it reopens.
	 * @throws Error when maestro's record of it names none.
	 */
	tree(id: string): Promise<string>;
	/**
	 * Applies concert `id`'s changeset staged; `conflicted` when it leaves unmerged paths.
	 * @throws Error with maestro's message when it does not apply otherwise.
	 */
	apply(id: string, dir: string): Promise<"applied" | "conflicted">;
	changeset(id: string): Promise<string | undefined>;
	/** A rejected `apply` step is a commit that conflicted with its base. */
	rejected(id: string): Promise<number>;
};

function str(o: Json, key: string): string {
	const v = o[key];
	if (typeof v !== "string") throw new Error(`maestro: ${key} is not a string`);
	return v;
}

function workOf({ elapsedMs, heldMs, stoppedMs }: Json) {
	if (typeof elapsedMs !== "number") return undefined;
	const idle = [heldMs, stoppedMs].map((ms) => Number(ms ?? 0));
	return idle.reduce((work, ms) => work - ms, elapsedMs);
}

const concertOf = (o: unknown): Concert => {
	if (!isJson(o)) throw new Error("maestro: a concert is not an object");
	return {
		id: str(o, "id"),
		status: str(o, "status"),
		pack: str(o, "pack"),
		composition: str(o, "composition"),
		tour: typeof o.tour === "string" ? o.tour : undefined,
		encoreOf: typeof o.encoreOf === "string" ? o.encoreOf : undefined,
		startedAt: typeof o.startedAt === "number" ? o.startedAt : undefined,
		settledAt: typeof o.settledAt === "number" ? o.settledAt : undefined,
		keep: typeof o.keep === "boolean" ? o.keep : undefined,
		workMs: workOf(o),
	};
};

async function baseOf(bin: string, id: string): Promise<string | undefined> {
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

const entriesOf = (reports: readonly Json[], key: string) =>
	reports.flatMap((r) => strings(r[key]));

const isSighting = (v: unknown): v is Sighting =>
	isJson(v) &&
	typeof v.path === "string" &&
	typeof v.cites === "string" &&
	typeof v.text === "string";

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

// The restack composition's apply nodes, which settle rejected on a conflict.
const APPLY_NODE = /(^|\/)apply$/;

const instancesOf = (doc: Json) =>
	Array.isArray(doc.instances) ? doc.instances.filter(isJson) : [];

const started = (i: Json) =>
	typeof i.startedAt === "number" ? i.startedAt : 0;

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

const outputOf = (doc: unknown, name: string) =>
	isJson(doc) && isJson(doc.outputs) ? doc.outputs[name] : undefined;

function outputPath(doc: unknown, name: string): string | undefined {
	if (!isJson(doc) || typeof doc.artifacts !== "string") return undefined;
	const output = isJson(doc.outputs) ? doc.outputs[name] : undefined;
	if (!isJson(output) || typeof output.path !== "string") return undefined;
	const path = join(doc.artifacts, output.path);
	return existsSync(path) ? path : undefined;
}

function pageOf(doc: unknown): string | undefined {
	const [page] = objectsIn(outputOf(doc, "page"));
	if (!page || !isJson(doc)) return undefined;
	return join(str(doc, "artifacts"), str(page, "path"));
}

const isPatch = (file: string) => file.endsWith(".patch");

function addedOf(doc: unknown): Record<string, number> | undefined {
	const dir = outputPath(doc, "changeset");
	if (!dir) return undefined;
	return Object.fromEntries(
		[...linesOf(dir)].map(([path, { added }]) => [path, added]),
	);
}

const outputText = (doc: unknown, name: string) => {
	const path = outputPath(doc, name);
	return path && readFileSync(path, "utf8").trim();
};

const upheldOf = (doc: unknown) =>
	outputText(doc, "upheld")
		?.replace(/^# .*\n/, "")
		.trim();

// A concert from before the `draft` output existed is a draft when it upheld findings.
function draftOf(doc: unknown, upheld?: string) {
	const draft = outputOf(doc, "draft");
	return typeof draft === "boolean"
		? draft
		: unresolvedOf(upheld) !== undefined;
}

function deliveredOf(doc: unknown) {
	const delivered = outputOf(doc, "delivered");
	return typeof delivered === "number" && Number.isInteger(delivered)
		? delivered
		: undefined;
}

function tierOf(doc: unknown) {
	const tier = outputOf(doc, "tier");
	return typeof tier === "string" ? tier : undefined;
}

function touchedOf(doc: unknown) {
	const touched = outputOf(doc, "touched");
	return Array.isArray(touched) ? strings(touched) : undefined;
}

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

const prOf = (doc: unknown) => outputText(doc, "pr") || undefined;

function blockingOf(doc: unknown) {
	const upheld = outputOf(doc, "upheld");
	if (!Array.isArray(upheld)) return undefined;
	return upheld
		.filter(isJson)
		.map((f) => `${String(f.where)}: ${String(f.issue)}`);
}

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

// The exit code of `maestro cs apply` that leaves unmerged paths in the checkout.
const APPLY_CONFLICT = 3;

// Parses stdout whatever the exit code, since `wait` exits with the concert's; writes stdout then stderr to `log`.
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

// The `revised` node is the slice's, built only when it revises a PR.
const REVISED_NODE = "revised";
const TIERED_REVIEW = /(^|\/)tiered_review\//;
// Older records name the tally `upheld`, and seat the consolidator outside `consolidate/`.
const TALLY = /(^|\/)tiered_review\/(tally|upheld)$/;
const LENS_NODE = /(^|\/)tiered_review\/.*\/lens$/;
const CONSOLIDATOR_NODE = /(^|\/)tiered_review\/(consolidate\/)?consolidator$/;

const nodeOf = (i: Json) => (typeof i.node === "string" ? i.node : "");

const roleOf = (node: string): SeatRun["role"] => {
	if (LENS_NODE.test(node)) return "lens";
	return CONSOLIDATOR_NODE.test(node) ? "consolidator" : "work";
};

const optional = (v: unknown) => (typeof v === "string" ? v : undefined);

const seatRunsOf = (instances: readonly Json[]): SeatRun[] =>
	instances
		.filter((i) => typeof i.profile === "string")
		.map((i) => ({
			name: str(i, "name"),
			role: roleOf(nodeOf(i)),
			profile: str(i, "profile"),
			model: optional(i.model),
			thinking: optional(i.thinking),
			tokens: Number(i.tokens ?? 0),
		}));

// Each instance's total is rounded, so up to a token per instance is no replaced attempt's.
function unclaimedOf(doc: Json, current: readonly Json[]) {
	const metrics = isJson(doc.metrics) ? doc.metrics : {};
	const total = tokensOf(
		Object.fromEntries(
			Object.keys(metrics).map((name) => [name, metric(metrics, name)]),
		),
	);
	const claimed = current.reduce((sum, i) => sum + Number(i.tokens ?? 0), 0);
	return total - claimed > current.length ? total - claimed : 0;
}

const objectsIn = (list: unknown) =>
	Array.isArray(list) ? list.filter(isJson) : [];

// The verdict the tally read, in older records as its own input; none when no consolidator was seated or delivered.
function verdictOf(inputs: Json) {
	if (isJson(inputs.verdict)) return inputs.verdict;
	const [first] = objectsIn(inputs.ruled);
	const value = first?.value;
	return isJson(value) && isJson(value.verdict) ? value.verdict : undefined;
}

// Older records number each lens's findings on their own, so their ids lack the lens the verdict names them by.
function keyOf(finding: Json) {
	const id = str(finding, "id");
	return id.includes("/") ? id : `${str(finding, "lens")}/${id}`;
}

function reviewOf(name: string, doc: unknown): Review {
	if (!isJson(doc) || !isJson(doc.inputs) || !isJson(doc.outputs))
		throw new Error(`maestro ls: ${name} records no review`);
	const upheld = new Set(objectsIn(doc.outputs.upheld).map(keyOf));
	const verdict = verdictOf(doc.inputs);
	const duplicates = objectsIn(verdict?.duplicates);
	const isUpheld = (key: string) =>
		upheld.has(key) ||
		duplicates.some((d) => d.finding === key && upheld.has(str(d, "of")));
	const round = name.slice(0, name.lastIndexOf("/") + 1);
	return {
		delivered: metric(doc.inputs, "delivered"),
		upheld: upheld.size,
		ruled: (verdict ? objectsIn(doc.inputs.held) : []).map((f) => ({
			lens: `${round}${str(f, "lens")}[${str(f, "lens")}]/lens`,
			upheld: isUpheld(keyOf(f)),
		})),
	};
}

const reviewsOf = (bin: string, id: string, current: readonly Json[]) =>
	Promise.all(
		current
			.filter(
				(i) =>
					TALLY.test(nodeOf(i)) &&
					(i.status === "ok" || i.status === "rejected"),
			)
			.toSorted((a, b) => started(a) - started(b))
			.map(async (i) => {
				const name = str(i, "name");
				return reviewOf(name, await json(bin, ["ls", id, name]));
			}),
	);

async function riskPresetOf(
	bin: string,
	id: string,
): Promise<Risk | undefined> {
	const doc = await json(bin, ["config", id]);
	if (!isJson(doc) || !Array.isArray(doc.presets))
		throw new Error(
			`maestro config ${id}: ${refusal(doc) || "its record names no presets"}`,
		);
	const presets = strings(doc.presets);
	return RISKS.find((r) => presets.includes(r));
}

async function listingOf(bin: string, id: string) {
	const doc = await json(bin, ["ls", id]);
	if (!isJson(doc) || !Array.isArray(doc.instances))
		throw new Error(
			`maestro ls ${id}: ${refusal(doc) || "its listing holds no instances"}`,
		);
	return doc;
}

async function sliceOf(bin: string, id: string): Promise<SliceRead> {
	const doc = await listingOf(bin, id);
	const instances = instancesOf(doc);
	// A node that never ran is listed as pending, under its id.
	const nodes = [
		...instances.map(nodeOf),
		...objectsIn(doc.pending).map((p) => str(p, "id")),
	];
	if (nodes.includes(REVISED_NODE)) return "revision";
	if (!nodes.some((n) => TIERED_REVIEW.test(n))) return "untiered";
	const current = instances.filter((i) => i.stale !== true);
	const [risk, reviews] = await Promise.all([
		riskPresetOf(bin, id),
		reviewsOf(bin, id, current),
	]);
	return {
		risk,
		seats: seatRunsOf(current),
		reviews,
		fixes: current.filter(
			(i) => FIX_NODE.test(nodeOf(i)) && i.status !== "skipped",
		).length,
		unclaimedTokens: unclaimedOf(doc, current),
	};
}

const isRead = (i: Json) =>
	typeof i.harness === "string" &&
	typeof i.name === "string" &&
	(isJson(i.notes) ||
		(typeof i.node === "string" && TESTER_NODES.includes(i.node)));

// A report's obstacles, lessons and sightings show as its row's notes, so reading only those rows saves a process per
// silent agent.
const agentsOf = (bin: string, id: string, doc: Json) =>
	Promise.all(
		instancesOf(doc)
			.filter(isRead)
			.map((i) => json(bin, ["ls", id, String(i.name)])),
	).then((docs) => docs.filter(isJson));

const IDENT = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const BUILD = "[0-9A-Za-z-]+";
// `maestro <semver>` as `--version` prints it: strict SemVer 2.
const VERSION_LINE = new RegExp(
	`^maestro ((?:0|[1-9]\\d*)(?:\\.(?:0|[1-9]\\d*)){2}(?:-${IDENT}(?:\\.${IDENT})*)?(?:\\+${BUILD}(?:\\.${BUILD})*)?)(?:\\s|$)`,
);

/** The oldest maestro the tour manager runs on: `config <concert> --json` prints `moduleDir` from this version. */
export const MAESTRO_FLOOR = "0.4.0-rc.2";

function quoted(out: string, err: string) {
	const texts = [out, err].map((t) => t.trim()).filter(Boolean);
	return texts.map((t) => JSON.stringify(t)).join(" and ") || '""';
}

// Numbers of 16 digits or more are clamped to 15, since Bun's parser throws past 64 bits.
function olderThanFloor(found: string) {
	return (
		Bun.semver.order(found.replace(/\d{16,}/g, "9".repeat(15)), MAESTRO_FLOOR) <
		0
	);
}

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

function listOf(doc: unknown): unknown[] {
	if (Array.isArray(doc)) return doc;
	const error = isJson(doc) ? doc.error : undefined;
	throw new Error(typeof error === "string" ? error : "maestro ls: not a list");
}

// The arguments of every live process. One that ends during the look has none.
const commandLines = () =>
	readdirSync("/proc")
		.filter((name) => /^\d+$/.test(name))
		.map((pid) => {
			try {
				return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
			} catch {
				return [];
			}
		});

const isOnTour = (tour: string) => (args: string[]) =>
	args.some((arg, i) => arg === "--tour" && args[i + 1] === tour);

export function maestro(bin = "maestro"): Maestro {
	return {
		concerts: async (tour, limit = WINDOW, kind) => {
			const rows = await json(bin, [
				"ls",
				"--tour",
				tour,
				...(limit === "all" ? ["--all"] : ["--limit", `${limit}`]),
				...(kind ? ["--composition", `${kind.pack}.${kind.composition}`] : []),
			]);
			return listOf(rows).map(concertOf);
		},
		ofKind: async ({ pack, composition }) => {
			const rows = await json(bin, [
				"ls",
				"--all",
				"--composition",
				`${pack}.${composition}`,
			]);
			return listOf(rows).map(concertOf);
		},
		// An older maestro exits 2 on `keep`, as on any unknown command.
		hasKeep: async () => (await run(bin, ["keep", "--help"], [0, 2])) === 0,
		keep: async (id, keep) => {
			await run(bin, ["keep", ...(keep ? [] : ["--clear"]), id]);
		},
		slice: (id) => sliceOf(bin, id),
		running: async () => {
			const rows = await json(bin, ["ls", "--status", "running", "--all"]);
			return listOf(rows).map(concertOf);
		},
		base: (id) => baseOf(bin, id),
		result: async (id) => resultOf(await json(bin, ["wait", id])),
		page: async (id) => pageOf(await json(bin, ["wait", id])),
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
				prBody: prOf(result),
				seenDir: outputPath(result, "seen"),
				guardsDir: outputPath(result, "guards"),
				proofDir: outputPath(result, "proof"),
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
			return instancesOf(await listingOf(bin, id)).filter(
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
		isPerforming: async (tour) => commandLines().some(isOnTour(tour)),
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
