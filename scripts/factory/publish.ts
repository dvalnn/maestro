// Landing a slice's change and showing it as its PR to `main`, once its publish settles (factory.md, Rules, Landing and
// PRs).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Forge,
	GHOST,
	type Issue,
	type NewPull,
	type Pull,
	REQUEST_CHANGES,
} from "../../.maestro/forge";
import { isJson } from "../../.maestro/json";
import type { Guards, Test } from "../guards";
import { isPublish, isSlice, startLandingCheck, tourOf } from "./concerts";
import { halt } from "./halt";
import type { Concert, Report, Spend } from "./maestro";
import { riskOf, stateOf } from "./pick";
import {
	batchBody,
	type ChildSection,
	childSectionsOf,
	type Data,
	dataOf,
	isInterim,
	type Moved,
	type Proof,
	type ProofResult,
	type ProofRow,
	type Publish,
	pullBody,
	type StackFix,
	specCommentOf,
	stackReviewOf,
	unresolvedOf,
} from "./route";
import { message } from "./text";
import {
	BASE,
	branchOf,
	type Entry,
	isLow,
	move,
	type Split,
	splitOf,
	startOf,
	type Tick,
	UNCONTINUED,
	writeSpec,
} from "./tick";

/** The PR `open` of `pull.head` with `pull`'s title and body, else a new one; `opened` when it is new. */
async function openPull(forge: Forge, pull: NewPull, open?: Pull) {
	if (!open) return { number: await forge.openPull(pull), opened: true };
	await forge.editPull(open.number, pull.title, pull.body);
	return { number: open.number, opened: false };
}

/** Forgets and removes a landed workspace; a failure is a warning, since the next landing replaces a leftover. */
async function closeWorkspace(tick: Tick, dir: string, name: string) {
	try {
		await tick.landing.close(dir, name);
	} catch (error) {
		const [reason] = message(error).split("\n");
		tick.say(`could not remove workspace ${name} at ${dir}: ${reason}`);
	}
}

/**
 * Runs `work` in a fresh jj workspace `factory-i<number>` of issue `number`, at
 * `$XDG_CACHE_HOME/maestro-factory/i<number>`, on revision `base`, then forgets and removes it; undefined when it
 * halted, keeping the workspace for the next tick to replace once the halt closes. A halt of `settling` the publish of an
 * already landed slice says so, not that the landing failed.
 */
async function inWorkspace<T>(
	tick: Tick,
	number: number,
	base: string,
	id: string,
	work: (dir: string) => Promise<T>,
	settling = false,
) {
	const name = `factory-i${number}`;
	const dir = join(tick.cache, `i${number}`);
	let done: T;
	try {
		await tick.landing.open(dir, name, base);
		done = await work(dir);
	} catch (error) {
		await halt(
			tick,
			settling
				? `publish of #${number} failed`
				: `landing of #${number} failed`,
			settling
				? `The slice of #${number}, built by \`${id}\`, landed, but its publish did not push or open its PR from the workspace \`${dir}\`:`
				: `The slice concert \`${id}\` of #${number} did not land from the workspace \`${dir}\`:`,
			message(error),
			"Look at the workspace first: closing this issue lets the next tick replace it with a fresh one.",
		);
		return undefined;
	}
	await closeWorkspace(tick, dir, name);
	return done;
}

/** Forgejo's draft marker: a title with it opens a draft, which the forge refuses to merge. */
export const DRAFT_PREFIX = "WIP: ";

/**
 * A PR's title and body, and whether it is a draft, which holds it unarmed. `seen` is the directory of transcripts the
 * slice drew, and the body with those it moved shown.
 */
type PullText = Pick<NewPull, "title" | "body"> & {
	draft: boolean;
	seen?: { dir: string; bodyWith(moved: readonly Moved[]): string };
};

/**
 * How a PR shows a landing: its `title`, whether it is a `draft`, its `body` around the writer's, and the `landed`
 * issues it holds.
 */
type Shown = {
	title: string;
	draft: boolean;
	body(written: string): string;
	landed: number[];
};

/** Whether a child of `split` other than `own`, the one landing now, is open and holds no section in `sections`. */
export async function awaitsLanding(
	tick: Tick,
	{ filed }: Split,
	sections: ReadonlyMap<number, ChildSection>,
	own?: number,
) {
	const unlanded = filed.filter((n) => n !== own && !sections.has(n));
	const open = await Promise.all(
		unlanded.map(async (n) => (await tick.forge.issue(n)).closed === undefined),
	);
	return open.includes(true);
}

/** A batch PR's `head`, and whether the PR is `freed` of its draft title. */
type Standing = { head: string; freed: boolean };

/**
 * Whether the stack review of `split` holds its batch PR a draft: it is due or running, it covers another head than
 * `at.head`, it rejected and its stack fix has yet to land (factory.md, Rules, Build: Stack review), or a stack fix
 * landed as a draft, which the owner frees and the review no longer holds.
 */
async function awaitsReview(tick: Tick, split: Split, at: Standing) {
	const epic = dataOf(
		specCommentOf(await tick.forge.comments(split.epic))?.body ?? "",
	);
	const stack = stackReviewOf(epic);
	if (stack.kind !== "settled") return true;
	// A settled review vouches only for the head it covers; no recorded head covers none.
	if (stack.head !== at.head) return true;
	return (
		!at.freed && (epic.findings !== undefined || epic.stackFix?.draft === true)
	);
}

/**
 * Whether the batch PR of `split`, holding `sections`, is a draft apart from the landing of child `own`: a child other
 * than `own` that is open has yet to land, another landing was a draft, or its stack review holds it.
 */
async function holdsDraft(
	tick: Tick,
	split: Split,
	sections: ReadonlyMap<number, ChildSection>,
	at: Standing,
	own?: number,
) {
	// A freed PR is judged by its review alone, so a draft fix the owner freed stays freed.
	if (at.freed) return awaitsReview(tick, split, at);
	const drafted = [...sections].some(([n, s]) => n !== own && s.draft);
	return (
		drafted ||
		(await awaitsLanding(tick, split, sections, own)) ||
		(await awaitsReview(tick, split, at))
	);
}

/** `title` as a PR carries it, with the draft prefix when `draft`. */
const titled = (title: string, draft: boolean) =>
	draft ? `${DRAFT_PREFIX}${title}` : title;

/** Arms PR `number`, which holds the issues `landed`, when every one is low risk (factory.md, Rules, Policy: Risk). */
export async function armIfLow(
	tick: Tick,
	number: number,
	landed: readonly number[],
) {
	const low = await Promise.all(
		landed.map(async (n) =>
			isLow(
				await tick.forge.issue(n),
				dataOf(specCommentOf(await tick.forge.comments(n))?.body ?? ""),
			),
		),
	);
	if (low.every(Boolean)) await tick.forge.arm(number);
}

/**
 * How the PR of split `split`, `open` or not yet, shows the landing of child `number` titled `subject`, `draft` or
 * not: the epic's title, one section per landed child that keeps the others', and a draft while its children and stack
 * review hold it (factory.md, Rules, Landing and PRs: PRs).
 */
async function batched(
	tick: Tick,
	split: Split,
	number: number,
	subject: string,
	draft: boolean,
	open: Pull | undefined,
	commit: string,
): Promise<Shown> {
	const { epic, filed } = split;
	const sections = childSectionsOf(open?.body ?? "");
	const at = {
		head: commit,
		freed: open?.title.startsWith(DRAFT_PREFIX) === false,
	};
	return {
		title: (await tick.forge.issue(epic)).title,
		draft: draft || (await holdsDraft(tick, split, sections, at, number)),
		body: (written) =>
			batchBody(
				new Map(sections).set(number, {
					draft,
					text: `# #${number} ${subject}\n\n${written}`,
				}),
				filed,
			),
		landed: [...new Set([...sections.keys(), number])],
	};
}

/**
 * Re-titles the open batch PR of `split` when its draft prefix no longer matches what holds it, and arms it when that
 * frees it and every child on it is low risk: its stack review cleared, or a child that closed unlanded no longer
 * holds it.
 */
export async function retitleBatch(tick: Tick, split: Split) {
	const head = branchOf(split.epic);
	const pull = (await tick.forge.pulls()).find((p) => p.head === head);
	if (!pull) return;
	const sections = childSectionsOf(pull.body);
	const freed = !pull.title.startsWith(DRAFT_PREFIX);
	const draft = await holdsDraft(tick, split, sections, {
		head: pull.sha,
		freed,
	});
	const epicTitle = (await tick.forge.issue(split.epic)).title;
	const title = titled(epicTitle, draft);
	if (title === pull.title) return;
	// Armed first, so a tick cut before the title edit arms again; the forge will not merge a PR still titled as a draft.
	if (!draft) await armIfLow(tick, pull.number, [...sections.keys()]);
	await tick.forge.editPull(pull.number, title, pull.body);
	if (!draft) await redraftIfMoved(tick, split, pull, epicTitle);
}

/** Arms PR `pull` for the `shown` landing unless that holds it a draft, then drafts it again when the head its review covers moved meanwhile. */
async function armFreed(
	tick: Tick,
	split: Split | undefined,
	pull: Pick<Pull, "number" | "head" | "sha">,
	shown: Shown,
) {
	if (shown.draft) return;
	await armIfLow(tick, pull.number, shown.landed);
	if (split) await redraftIfMoved(tick, split, pull, shown.title);
}

/**
 * Titles the batch PR of `split` a draft again and drops its review when its head moved off `freed`, which its settled
 * review covered. The forge's arm takes no expected head, so this read narrows the race.
 */
async function redraftIfMoved(
	tick: Tick,
	split: Split,
	freed: Pick<Pull, "number" | "head" | "sha">,
	epicTitle: string,
) {
	const now = (await tick.forge.pulls()).find((p) => p.head === freed.head);
	if (!now || now.sha === freed.sha) return;
	const covered = await epicData(tick, split.epic);
	const stack = stackReviewOf(covered);
	if (stack.kind !== "settled" || stack.head !== freed.sha) return;
	await tick.forge.editPull(now.number, titled(epicTitle, true), now.body);
	const epic = await tick.forge.issue(split.epic);
	const data = dataOf(
		specCommentOf(await tick.forge.comments(split.epic))?.body ?? "",
	);
	await writeSpec(
		tick,
		split.epic,
		stateOf(epic) ?? "in-progress",
		unreviewed(data),
	);
	tick.say(`#${split.epic}'s batch PR moved as it was freed, drafted again`);
}

/**
 * `data` of an epic whose stack review is to run again: it holds neither the review nor its findings, nor the mark that
 * they were filed.
 */
export const unreviewed = (data: Data): Data => ({
	...data,
	stackFix: data.stackFix && { ...data.stackFix, filed: undefined },
	stackReview: undefined,
	reviewHead: undefined,
	findings: undefined,
});

/** The data of epic `epic`'s spec comment. */
export async function epicData(tick: Tick, epic: number) {
	return dataOf(specCommentOf(await tick.forge.comments(epic))?.body ?? "");
}

/** `data` with the stack fix commit `from` replaced by its rewrite `to`; other data is kept. */
export const carryFix = (data: Data, from: string, to: string): Data => ({
	...data,
	stackFix: data.stackFix && {
		...data.stackFix,
		landed: data.stackFix.landed === from ? to : data.stackFix.landed,
	},
});

/**
 * Records `to` as the head that the settled stack review of `split`'s epic covers, and as the stack fix commit, when a
 * deliberate push moved the batch PR from `from`, the head each held. A lone PR has no split and records nothing. A
 * push from any other head records nothing, so the gate holds it.
 */
async function carryHead(
	tick: Tick,
	split: Split | undefined,
	from: string | undefined,
	to: string,
) {
	if (!split || from === undefined) return;
	const { epic } = split;
	const data = await epicData(tick, epic);
	const stack = stackReviewOf(data);
	const reviewed = stack.kind === "settled" && stack.head === from;
	const fix = data.stackFix?.landed === from;
	if (!reviewed && !fix) return;
	const issue = await tick.forge.issue(epic);
	await writeSpec(tick, epic, stateOf(issue) ?? "in-progress", {
		...carryFix(data, from, to),
		reviewHead: reviewed ? to : data.reviewHead,
	});
}

/**
 * Records that the head of `split`'s batch PR is no stack fix commit, a child's landing having pushed past it, so its
 * next encore folds into the head again.
 */
async function leaveFix(tick: Tick, split: Split | undefined) {
	if (!split) return;
	const data = await epicData(tick, split.epic);
	if (!data.stackFix?.landed) return;
	const issue = await tick.forge.issue(split.epic);
	await writeSpec(tick, split.epic, stateOf(issue) ?? "in-progress", {
		...data,
		stackFix: { ...data.stackFix, landed: undefined },
	});
}

/**
 * What each slice concert of `tour` spent, oldest first, the one still running left out. A publish that settled adds
 * its spend to the slice it follows, so a row covers the writer and the prover too.
 */
async function spendOf(tick: Tick, tour: readonly Concert[]) {
	const done = tour
		.filter((c) => (isSlice(c) || isPublish(c)) && c.status !== "running")
		.reverse();
	const spends = await Promise.all(done.map((c) => tick.maestro.spend(c.id)));
	const rows: Spend[] = [];
	done.forEach((c, i) => {
		const spent = spends[i] as Spend;
		const last = rows.at(-1);
		if (!isPublish(c)) rows.push(spent);
		else if (last) rows[rows.length - 1] = withSpend(last, spent);
	});
	return rows;
}

/** `row` with the time and tokens of `extra` added. */
const withSpend = (row: Spend, extra: Spend): Spend => ({
	...row,
	elapsedMs: row.elapsedMs + extra.elapsedMs,
	input: row.input + extra.input,
	output: row.output + extra.output,
	cacheRead: row.cacheRead + extra.cacheRead,
	cacheWrite: row.cacheWrite + extra.cacheWrite,
});

const GUARDS_FILE = "guards.json";

/**
 * The tests sorted in the `guards` directory `dir`, none when it holds no such file or one that does not parse. A sandbox
 * wrote `dir`, so only a regular file in it is read: a link there could name any file of the host. A malformed
 * file costs the landing nothing.
 */
function guardsOf(dir: string): Guards | undefined {
	const held = readdirSync(dir, { withFileTypes: true }).some(
		(f) => f.isFile() && f.name === GUARDS_FILE,
	);
	if (!held) return undefined;
	let doc: unknown;
	try {
		doc = JSON.parse(readFileSync(join(dir, GUARDS_FILE), "utf8"));
	} catch {
		return undefined;
	}
	if (!isJson(doc)) return undefined;
	const isTest = (t: unknown): t is Test =>
		isJson(t) && typeof t.file === "string" && typeof t.name === "string";
	const tests = (found: unknown) =>
		Array.isArray(found) && found.every(isTest) ? found : undefined;
	const { red, unloaded, green } = {
		red: tests(doc.red),
		unloaded: tests(doc.unloaded),
		green: tests(doc.green),
	};
	return red && unloaded && green ? { red, unloaded, green } : undefined;
}

const SCRIPTS_DIR = "scripts";
const MAIN_SCRIPT = "prove.sh";
const RESULT_FILE = /^(\d+)\.json$/;

const isText = (v: unknown): v is string => typeof v === "string";
const isTexts = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every(isText);

const parsed = (text: string): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

/** `doc` as a claim's measurement, none when it has the wrong shape or says nothing. */
function measurementOf(doc: unknown): ProofResult | undefined {
	if (!isJson(doc)) return undefined;
	const { result, rows, ignored = [], notCovered = [] } = doc;
	const isRow = (r: unknown): r is ProofRow =>
		isJson(r) &&
		isText(r.what) &&
		isText(r.before) &&
		isText(r.after) &&
		(r.note === undefined || isText(r.note));
	// A reason counts only with no rows: a script that measured and then hedged still measured.
	const unmeasured = !(Array.isArray(rows) && rows.length);
	if (unmeasured && isText(doc.notMeasured) && doc.notMeasured.trim())
		return { notMeasured: doc.notMeasured };
	if (!isText(result) || !result.trim()) return undefined;
	if (!Array.isArray(rows) || !rows.every(isRow)) return undefined;
	if (!isTexts(ignored) || !isTexts(notCovered)) return undefined;
	return { result, rows, ignored, notCovered };
}

/**
 * The prover's files in the `proof` directory `dir`: each `<n>.json` as claim `n`'s measurement, parsed here, and
 * the files of its `scripts` directory, `prove.sh` first. A sandbox wrote `dir`, so only regular files directly in it
 * and in `scripts` are read: a link there could name any file of the host. A file that does not parse is no measurement.
 */
function proofOf(dir: string): Proof {
	const regular = (at: string) =>
		readdirSync(at, { withFileTypes: true }).filter((f) => f.isFile());
	const read = (name: string) => readFileSync(join(dir, name), "utf8");
	const results: Record<number, ProofResult> = {};
	for (const f of regular(dir)) {
		const n = RESULT_FILE.exec(f.name)?.[1];
		if (!n) continue;
		const measured = measurementOf(parsed(read(f.name)));
		if (measured) results[Number(n)] = measured;
	}
	const scriptsAt = join(dir, SCRIPTS_DIR);
	// A link in place of the directory is no directory here.
	const scripts = readdirSync(dir, { withFileTypes: true }).some(
		(f) => f.isDirectory() && f.name === SCRIPTS_DIR,
	)
		? regular(scriptsAt)
				.map((f) => ({
					name: f.name,
					text: readFileSync(join(scriptsAt, f.name), "utf8").trimEnd(),
				}))
				.sort(
					(a, b) =>
						Number(b.name === MAIN_SCRIPT) - Number(a.name === MAIN_SCRIPT) ||
						(a.name < b.name ? -1 : 1),
				)
		: [];
	return { results, scripts };
}

/** Whether the PR of `data` opens from a fresh tiny build with no publish, which a failed publish's does not. */
const isTiny = ({ publish, revisionBase }: Data, { tier }: Report) =>
	tier === "tiny" && !revisionBase && !publish?.concert;

/**
 * The PR text of `issue`'s slice, with its `report`, the build's merged with its publish's, and the `spend` of its
 * concerts (factory.md, Rules, Landing and PRs: PRs).
 */
function pullText(
	issue: Issue,
	data: Data,
	report: Report,
	spend: readonly Spend[],
	diff?: string,
) {
	const result = data.result;
	if (!result?.spec) throw new Error(`#${issue.number} holds no spec`);
	const landed = {
		issue: issue.number,
		spend,
		risk: riskOf(issue, result.risk),
		upheld: report.upheld,
		result,
		pr: report.pr,
		notice: report.notice,
		interim: isInterim(report.upheld, data.attempts),
		reviewers: report.reviewers,
		touched: report.touched,
		guards: report.guards ? guardsOf(report.guards) : undefined,
		proof: report.proof ? proofOf(report.proof) : undefined,
		title: issue.title,
		diff,
	};
	return {
		title: result.spec.subject,
		body: pullBody(landed),
		draft: report.draft === true,
		seen: report.seen
			? {
					dir: report.seen,
					bodyWith: (moved: readonly Moved[]) => pullBody({ ...landed, moved }),
				}
			: undefined,
	};
}

/** Every review's id, so reading reviews fetches no inline comments. */
const NO_COMMENTS = Number.MAX_SAFE_INTEGER;

/**
 * Says on PR `pull` that revision `id` of `entry` landed on it, with the conflicts it resolved, and asks each official
 * reviewer who requested changes on it, but a deleted one, to review again (factory.md, Rules, Landing and PRs: PRs).
 */
async function answer(tick: Tick, { data }: Entry, id: string, pull: number) {
	const requested = (await tick.forge.reviews(pull, NO_COMMENTS)).filter(
		(r) => r.official && r.state === REQUEST_CHANGES,
	);
	const reviewers = [
		...new Set(requested.map((r) => r.author).filter((a) => a !== GHOST)),
	];
	const conflicted = data.conflicted ?? [];
	await tick.forge.comment(
		pull,
		[
			`Revised by concert \`${id}\`; the description covers this ticket's change again.`,
			...(conflicted.length
				? [
						`It is rebased onto \`main\`, with the conflicts in ${conflicted.map((p) => `\`${p}\``).join(", ")} resolved.`,
					]
				: []),
			...(reviewers.length
				? [`Review requested again from ${reviewers.join(", ")}.`]
				: []),
		].join(" "),
	);
	if (reviewers.length) await tick.forge.requestReview(pull, reviewers);
}

/**
 * Whether the PR `number`, which the tick just opened, carries the `commit` it pushed. When it does not, a hand push
 * reached the PR in the `opened` event the tour manager sent, which the check workflow passes unchecked: the PR becomes
 * a draft, which the forge refuses to merge, and the tick halts. The retry pushes `commit` again and rewrites the title.
 */
async function holdsPushed(
	tick: Tick,
	{ issue }: Entry,
	number: number,
	commit: string,
	title: string,
	body: string,
) {
	const head = (await tick.forge.pulls()).find((p) => p.number === number)?.sha;
	if (head === commit) return true;
	await tick.forge.editPull(number, titled(title, true), body);
	await halt(
		tick,
		`PR #${number} of #${issue.number} holds a head the tick did not push`,
		`The tick pushed \`${commit}\` for #${issue.number} and opened PR #${number}, but the PR's head is \`${head}\`. The forge's check passed that head without running a step.`,
		`PR #${number} is a draft and unarmed.`,
		"Look at the PR's head first: closing this issue lets the next tick push the landed commit to it again and rewrite its title.",
	);
	return false;
}

/**
 * Pushes `commit` of slice `id` from `dir` as `entry`'s branch and opens or rewrites its PR, a draft when `draft`,
 * shows the transcripts it moved in its body, answers its reviewers when it revised the PR, then arms a low one unless
 * it is a draft. A child of `split` lands as its section of the split's PR, which is armed when every child on it is low
 * and nothing holds it a draft. Returns its number, or undefined when it halted on a PR it opened whose head is not
 * `commit`.
 */
async function publish(
	tick: Tick,
	entry: Entry,
	id: string,
	dir: string,
	commit: string,
	{ draft, seen, ...pull }: NewPull & Omit<PullText, "title" | "body">,
	split: Split | undefined,
) {
	await tick.forge.push(dir, commit, pull.head, "force");
	await carryHead(tick, split, entry.data.revisionBase, commit);
	await leaveFix(tick, split);
	const open = (await tick.forge.pulls()).find((p) => p.head === pull.head);
	const shown = split
		? await batched(
				tick,
				split,
				entry.issue.number,
				pull.title,
				draft,
				open,
				commit,
			)
		: {
				title: pull.title,
				draft,
				body: (written: string) => written,
				landed: [entry.issue.number],
			};
	const title = titled(shown.title, shown.draft);
	const body = shown.body(pull.body);
	const { number, opened } = await openPull(
		tick.forge,
		{ ...pull, title, body },
		open,
	);
	if (
		opened &&
		!(await holdsPushed(tick, entry, number, commit, title, body))
	) {
		return undefined;
	}
	// The pictures are attached to the PR, so its body shows them once it exists.
	const moved = seen ? await attachMoved(tick.forge, seen.dir, number) : [];
	if (seen && moved.length)
		await tick.forge.editPull(number, title, shown.body(seen.bodyWith(moved)));
	// Answering before arming keeps a PR merged at once open for it, and before recording lets a tick cut while
	// answering land and answer again. A PR this landing opened had no one to answer, nor has the retry of an encore
	// of a landing conflict or of a failed landing check, which never had one.
	const answers =
		!opened && !entry.data.conflict && entry.data.checked === undefined;
	if (entry.data.revisionBase && answers) await answer(tick, entry, id, number);
	await armFreed(tick, split, { number, head: pull.head, sha: commit }, shown);
	return number;
}

/**
 * The transcripts in the `seen` directory `dir`, each picture attached to PR `pull`. A sandbox wrote `dir`, so only its
 * regular files are read: a link there could name any file of the host. The pictures go up one at a time, and one the
 * forge refuses is left out with its reason: a picture never costs the landing.
 */
async function attachMoved(forge: Forge, dir: string, pull: number) {
	const files = readdirSync(dir, { withFileTypes: true })
		.filter((f) => f.isFile())
		.map((f) => f.name);
	const names = new Set(
		files.flatMap((f) => /^(.+)\.(?:diff|png)$/.exec(f)?.[1] ?? []),
	);
	const moved: Moved[] = [];
	for (const name of names) {
		const png = `${name}.png`;
		const diff = `${name}.diff`;
		moved.push({
			name,
			picture: files.includes(png)
				? await forge
						.attach(pull, join(dir, png))
						.catch((error) => ({ refused: message(error) }))
				: undefined,
			diff: files.includes(diff)
				? readFileSync(join(dir, diff), "utf8")
				: undefined,
		});
	}
	return moved;
}

/**
 * Writes `entry`'s landed slice `concert` back: `in-review` with its PR `pull`. A slice whose review left `upheld`
 * findings spends an attempt as a rejected one does, and while one is left the ticket is marked `unresolved`, for an
 * encore to take them.
 */
async function record(
	tick: Tick,
	{ issue, data }: Entry,
	concert: string | undefined,
	pull: number,
	upheld: string | undefined,
) {
	const left = unresolvedOf(upheld) !== undefined;
	await move(tick, issue.number, "in-review");
	await writeSpec(tick, issue.number, "in-review", {
		...data,
		...UNCONTINUED,
		concert,
		failure: undefined,
		attempts: left ? (data.attempts ?? 0) + 1 : data.attempts,
		unresolved: isInterim(upheld, data.attempts) || undefined,
	});
	tick.say(
		`#${issue.number} is in review as PR #${pull}${isInterim(upheld, data.attempts) ? ", interim: its upheld findings go to the next attempt" : ""}`,
	);
}

/**
 * A landing that applied cleanly: the `commit` it made, or the merge that failed `just check`; else that the slice
 * conflicts with the base it landed on.
 */
type Landed = { commit: string } | { failed: CheckFailure } | "conflicted";

/** A slice whose merge onto `main` failed `just check`: the `commit` of the merge and the `output` tail. */
type CheckFailure = { commit: string; output: string };

/**
 * Whether the slice `id` was cut at a commit other than the landing `base`, which moved since; true when its cut commit
 * cannot be read.
 */
function moved(tour: readonly Concert[], id: string, base: string) {
	return tour.find((c) => c.id === id)?.base !== base;
}

/**
 * Checks the landing merge commit `merge` of `issue`, in the workspace at `dir`, in a concert whose lane is cut at it,
 * and waits for its settle: the failure when it settled rejected, else the commit to publish, which is `merge`, or
 * `merge` with what the check wrote folded in, described as `message`.
 * @throws Error when the check does not start, settles failed, or its writes do not apply.
 */
async function checkMerge(
	tick: Tick,
	issue: Issue,
	merge: string,
	dir: string,
	message: string,
): Promise<{ commit: string } | { failed: CheckFailure }> {
	const id = await startLandingCheck(tick, issue, merge);
	const settled = await tick.maestro.check(id);
	if (settled.status === "rejected")
		return { failed: { commit: merge, output: settled.tail } };
	if (settled.status === "failed")
		throw new Error(`the landing check ${id} failed: ${settled.reason}`);
	if (!settled.patch) return { commit: merge };
	if ((await tick.maestro.apply(id, dir)) === "conflicted")
		throw new Error(`the writes of the landing check ${id} conflict in ${dir}`);
	return { commit: await tick.landing.squash(dir, message) };
}

/**
 * Applies ok slice `id` of `entry` in the workspace at `dir`, squashed into `revisionBase` when it revises, unless that
 * is a stack fix commit (`onFix`), which it lands on top of as a commit of its own, on `base`.
 * When `base` moved since the slice was cut, it checks the merge in a sandboxed concert first and returns the failure.
 * @throws Error when a revision does not apply, or the spec holds no subject.
 */
async function landIn(
	tick: Tick,
	entry: Entry,
	id: string,
	dir: string,
	base: string,
	onFix: boolean,
): Promise<Landed> {
	const { issue, data } = entry;
	const subject = data.result?.spec?.subject;
	if (subject === undefined) throw new Error(`#${issue.number} holds no spec`);
	// The ticket's own tour, since the tick's window may no longer hold a slice that was parked meanwhile.
	const tour = await tick.maestro.concerts(
		tourOf(tick.milestone, issue.number),
	);
	if ((await tick.maestro.apply(id, dir)) === "conflicted") {
		if (data.revisionBase)
			throw new Error(`the revision ${id} conflicts in ${dir}`);
		return "conflicted";
	}
	const message = `${subject}\n\nRefs: #${issue.number}\n`;
	// A revision folds into the commit it revises, but a stack fix commit is no ticket's to fold into.
	const merge =
		data.revisionBase && !onFix
			? await tick.landing.squash(dir, message)
			: await tick.landing.describe(dir, message);
	let commit = merge;
	if (!data.revisionBase && moved(tour, id, base)) {
		const checked = await checkMerge(tick, issue, merge, dir, message);
		if ("failed" in checked) return checked;
		commit = checked.commit;
	}
	return { commit };
}

/**
 * Commits slice `id` of `entry` in the workspace at `dir`, on the base it was cut from, and merges it onto the landing
 * base `onto`; what the merge holds for an encore to resolve.
 * @throws Error when the slice does not apply there, or conflicts with `main` where no build can be told how, or not at all.
 */
async function mergeOnto(
	tick: Tick,
	{ issue }: Entry,
	id: string,
	text: string,
	dir: string,
	onto: string,
) {
	if ((await tick.maestro.apply(id, dir)) === "conflicted")
		throw new Error(`the slice ${id} conflicts on its own base in ${dir}`);
	const head = await tick.landing.describe(
		dir,
		`${text}\n\nRefs: #${issue.number}\n`,
	);
	const merged = await tick.landing.conflicts(head, onto);
	if (!merged)
		throw new Error(
			`the slice ${id} conflicted on landing but merges cleanly onto ${onto}`,
		);
	if ("untold" in merged)
		throw new Error(
			`the slice ${id} conflicts with main where no build can be told how: ${merged.untold.join(", ")}`,
		);
	return { head, merged };
}

/**
 * Routes the landing conflict of fresh slice `id` of `entry`: merges the slice, cut at its own base, onto the landing
 * base `onto`, the tick's `main` or its split's PR head, and records the merge as the ticket's `revisionBase`, then
 * moves it to `ready-for-agent` for an encore to resolve. It spends no attempt. False when it halted.
 */
async function routeConflict(
	tick: Tick,
	entry: Entry,
	id: string,
	title: string,
	onto: string,
) {
	const { issue, data } = entry;
	// The ticket's own tour, since the tick's window may no longer hold a slice that was parked meanwhile.
	const tour = await tick.maestro.concerts(
		tourOf(tick.milestone, issue.number),
	);
	const base = tour.find((c) => c.id === id)?.base;
	if (!base) {
		await halt(
			tick,
			`landing of #${issue.number} failed`,
			`The slice concert \`${id}\` of #${issue.number} conflicts with \`main\`, and its \`target.base\` is unknown:`,
			`\`maestro config ${id}\` names none, so it cannot be merged onto \`main\`.`,
			"Land it by hand: closing this issue lets the next tick land it again.",
		);
		return false;
	}
	const merged = await inWorkspace(tick, issue.number, base, id, (dir) =>
		mergeOnto(tick, entry, id, title, dir, onto),
	);
	if (!merged) return false;
	const { head, merged: found } = merged;
	await move(tick, issue.number, "ready-for-agent");
	await writeSpec(tick, issue.number, "ready-for-agent", {
		...data,
		concert: id,
		encore: id,
		failure: undefined,
		revisionBase: found.commit,
		conflicted: found.paths,
		conflict: {
			main: onto,
			batch: onto === tick.main ? undefined : true,
			head,
			deletedOnto: found.deletedOnto,
			deletedInHead: found.deletedInHead,
		},
	});
	tick.say(
		`#${issue.number}'s slice conflicts with main, routed to ready-for-agent: ${found.paths.join(", ")}`,
	);
	return true;
}

/**
 * Sends `entry`'s slice `id`, whose merge onto `main` failed `just check`, back to `ready-for-agent` for an encore cut
 * at the merge, with its attempts kept (factory.md, Rules, Landing and PRs).
 */
export async function reencore(
	tick: Tick,
	{ issue, data }: Entry,
	id: string,
	{ commit, output }: CheckFailure,
) {
	await move(tick, issue.number, "ready-for-agent");
	await writeSpec(tick, issue.number, "ready-for-agent", {
		...data,
		...UNCONTINUED,
		concert: id,
		failure: `just check failed on the slice merged onto main:\n${output}`,
		encore: id,
		revisionBase: commit,
		checked: output,
	});
	tick.say(
		`#${issue.number}'s slice failed just check on main, back to ready-for-agent`,
	);
}

/** Whether `base` is the stack fix commit `landed` records; a `true` flag holds no commit, so any base is. */
const isFixCommit = (landed: StackFix["landed"], base: string) =>
	landed === true || (landed !== undefined && landed === base);

/**
 * Lands ok slice `id` of `entry` in a fresh workspace on its base (`main`, or its split's PR head) and records its
 * commit as the `publish` the ticket waits on, in `in-progress`; a fresh slice that conflicts with it goes back to
 * `ready-for-agent` for an encore, as does one whose merge onto `main` failed `just check`. False when it halted,
 * keeping the workspace.
 */
export async function land(tick: Tick, entry: Entry, id: string) {
	const { issue, data } = entry;
	const split = await splitOf(tick, issue);
	const base =
		data.revisionBase ?? (await startOf(tick, issue.number, split)).base;
	const onFix =
		!!data.revisionBase &&
		!!split &&
		isFixCommit(
			(await epicData(tick, split.epic)).stackFix?.landed,
			data.revisionBase,
		);
	const landed = await inWorkspace(tick, issue.number, base, id, (dir) =>
		landIn(tick, entry, id, dir, base, onFix),
	);
	if (landed === undefined) return false;
	if (landed === "conflicted")
		return routeConflict(
			tick,
			entry,
			id,
			data.result?.spec?.subject ?? "",
			base,
		);
	if ("failed" in landed) await reencore(tick, entry, id, landed.failed);
	else await recordLanding(tick, entry, id, landed.commit);
	return true;
}

/** Writes `entry`'s landed `commit` of slice `id` back as the `publish` it waits on, still `in-progress`. */
async function recordLanding(
	tick: Tick,
	{ issue, data }: Entry,
	id: string,
	commit: string,
) {
	// A cut slice start leaves the ticket in `ready-for-agent`, where the publish step would skip it.
	await move(tick, issue.number, "in-progress");
	await writeSpec(tick, issue.number, "in-progress", {
		...data,
		concert: id,
		publish: { commit, build: id },
	});
	tick.say(
		`#${issue.number}'s slice landed as ${commit.slice(0, 12)}, to publish`,
	);
}

/**
 * Pushes stack fix `commit` from `dir` to batch PR `pull` while it is still at `pull.sha`. Gives the commit, or
 * `"moved"` when the PR's head moved.
 * @throws Error when the push fails with the head unchanged.
 */
async function pushFix(tick: Tick, dir: string, commit: string, pull: Pull) {
	try {
		await tick.forge.push(dir, commit, pull.head, { lease: pull.sha });
	} catch (error) {
		// A refused lease and any other failed push look alike, so the PR's head tells them apart.
		const now = (await tick.forge.pulls()).find((p) => p.head === pull.head);
		if (now?.sha === pull.sha) throw error;
		// The forge took the push and the connection dropped after: the fix landed.
		return now?.sha === commit ? commit : "moved";
	}
	return commit;
}

/**
 * Lands ok stack fix `id` of epic `entry` as one new commit on the head of batch PR `pull`, which the fix was cut at,
 * after one landing check, and pushes it only while the PR is still at that head, once `recorded` has the commit. Gives
 * the commit, `"failed"` when the check settled rejected, `"moved"` when the push found the PR's head moved, and false
 * when it halted, keeping the workspace.
 */
export async function landFix(
	tick: Tick,
	{ issue }: Entry,
	id: string,
	pull: Pull,
	recorded: (commit: string) => Promise<void>,
): Promise<string | "failed" | "moved" | false> {
	const message = `fix: answer the stack review of #${issue.number}\n\nRefs: #${issue.number}\n`;
	const landed = await inWorkspace(
		tick,
		issue.number,
		pull.sha,
		id,
		async (dir) => {
			if ((await tick.maestro.apply(id, dir)) === "conflicted")
				throw new Error(
					`the stack fix ${id} conflicts on its own base in ${dir}`,
				);
			const merge = await tick.landing.describe(dir, message);
			const checked = await checkMerge(tick, issue, merge, dir, message);
			if ("failed" in checked) return "failed";
			// Recorded first, so a tick cut after the push finds the commit on the PR and routes it as landed.
			await recorded(checked.commit);
			return pushFix(tick, dir, checked.commit, pull);
		},
	);
	return landed ?? false;
}

/**
 * Routes the settled publish `published.concert` of `entry`'s landed slice, or with none the build's report alone:
 * pushes the landed commit from a reopened workspace, opens or rewrites its PR from the build's report and the
 * publish's, answers a revision's reviewers, arms a low PR, then records the ticket `in-review`. A publish that did not
 * settle ok, or that maestro no longer holds, takes the body, pictures, guards and proof from the build's own report; it spends no attempt and halts
 * nothing. Does nothing while the publish runs; false when the push or the PR halted, keeping the workspace
 * (factory.md, Rules, Landing and PRs).
 */
export async function settlePublish(
	tick: Tick,
	entry: Entry,
	published: Publish,
) {
	const { concert, build } = published;
	if (concert && (await running(tick, concert))) return true;
	const result =
		concert && (await tick.maestro.has(concert))
			? await tick.maestro.result(concert)
			: undefined;
	const shown =
		concert && result?.status === "ok"
			? await tick.maestro.report(concert)
			: undefined;
	const built = await tick.maestro.report(build);
	// With no publish, the build's own report holds the body, pictures, guards and proof.
	return pullOfBuild(
		tick,
		entry,
		published,
		shown
			? {
					...built,
					pr: shown.pr,
					seen: shown.seen,
					guards: shown.guards,
					proof: shown.proof,
				}
			: built,
	);
}

/** Whether `concert` runs, listed in the tick's window or, past it, among every running concert. */
async function running(tick: Tick, concert: string) {
	const listed = tick.concerts.find((c) => c.id === concert);
	if (listed) return listed.status === "running";
	return (await tick.maestro.running()).some((c) => c.id === concert);
}

/**
 * Pushes `entry`'s landed commit and opens or rewrites its PR from `report`, the build's with a publish's `pr`, `seen`,
 * `guards` and `proof`, and records it.
 */
async function pullOfBuild(
	tick: Tick,
	entry: Entry,
	{ build, commit }: Publish,
	report: Report,
) {
	const { issue, data } = entry;
	// The ticket's own tour, since the tick's window may no longer hold the slices of a long one.
	const tour = await tick.maestro.concerts(
		tourOf(tick.milestone, issue.number),
	);
	const diff = isTiny(data, report)
		? await tick.landing.diff(commit)
		: undefined;
	const text = pullText(issue, data, report, await spendOf(tick, tour), diff);
	const split = await splitOf(tick, issue);
	const head = branchOf(split?.epic ?? issue.number);
	const pull = await inWorkspace(
		tick,
		issue.number,
		commit,
		build,
		(dir) =>
			publish(
				tick,
				entry,
				build,
				dir,
				commit,
				{ ...text, head, base: BASE },
				split,
			),
		true,
	);
	if (pull === undefined) return false;
	await record(tick, entry, build, pull, report.upheld);
	return true;
}

/** How `republish` re-creates a PR's commits: on `base`, by `recreate` in the workspace, and what runs just before the push. */
export type Republish = {
	base: string;
	recreate(dir: string): Promise<{ commit: string } | "conflicted" | "refused">;
	before?(): Promise<void>;
};

/**
 * Re-creates the commits of PR `pull` in a landing workspace as `how` says, on behalf of the tip `entry`, checks the
 * new tip as a landing does, keeping its description and force-pushes it to the PR's branch. The commits that
 * `recreate` refuses, or that conflict, push nothing. Gives the check's failure, or the new tip; false when it halted,
 * keeping the workspace.
 */
export async function republish(
	tick: Tick,
	{ issue }: Entry,
	pull: Pull,
	id: string,
	how: Republish,
) {
	const done = await inWorkspace(
		tick,
		issue.number,
		how.base,
		id,
		async (dir) => {
			const made = await how.recreate(dir);
			if (typeof made === "string") return made;
			// The check's writes fold into the new tip, so its own description stays: a stack fix commit keeps its subject.
			const checked = await checkMerge(
				tick,
				issue,
				made.commit,
				dir,
				await tick.landing.description(dir, made.commit),
			);
			if ("failed" in checked) return checked;
			await how.before?.();
			await tick.forge.push(dir, checked.commit, pull.head, "force");
			return checked;
		},
	);
	return done ?? false;
}

/**
 * Re-creates the commits of `entry`'s PR `pull`, one for a lone PR and each child's for its `split`'s batch, which fell
 * behind `main` without a conflict, on the tick's `main` for slice concert `id`, then checks and pushes
 * them (`republish`). A low PR that is no draft is armed again. A check that settles rejected sends the ticket to
 * `ready-for-agent`, as a failed landing check does. A batch whose commits conflict in the rebase gives `"conflicted"`,
 * for a restack. False when it halted.
 */
export async function rebase(
	tick: Tick,
	entry: Entry,
	pull: Pull,
	id: string,
	split: Split | undefined,
) {
	const { issue } = entry;
	const done = await republish(tick, entry, pull, id, {
		base: tick.main,
		recreate: (dir) => tick.landing.rebase(dir, pull.sha, tick.main),
	});
	if (!done) return false;
	if (typeof done === "string") return "conflicted";
	if ("failed" in done) {
		await reencore(tick, entry, id, done.failed);
		return true;
	}
	await carryHead(tick, split, pull.sha, done.commit);
	if (!pull.title.startsWith(DRAFT_PREFIX))
		await armIfLow(
			tick,
			pull.number,
			split ? [...childSectionsOf(pull.body).keys()] : [issue.number],
		);
	tick.say(`#${issue.number}: PR #${pull.number} fell behind main, rebased`);
	return true;
}
