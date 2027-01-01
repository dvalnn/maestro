// Landing a slice's change and showing it as its PR to `main` (factory.md, Rules, Landing and PRs).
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
import {
	BASELINES,
	countOf,
	type ExportDelta,
	exportDelta,
	type Health,
	indexOf,
	packagesOf,
	suppressionsOf,
} from "../shape";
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
	specCommentOf,
	stackReviewOf,
	unresolvedOf,
} from "./route";
import { message } from "./text";
import {
	BASE,
	branchOf,
	type Entry,
	headMoved,
	mergesItself,
	move,
	type Split,
	splitOf,
	startOf,
	type Tick,
	UNCONTINUED,
	writeSpec,
} from "./tick";

async function openPull(forge: Forge, pull: NewPull, open?: Pull) {
	if (!open) return { number: await forge.openPull(pull), opened: true };
	await forge.editPull(open.number, pull.title, pull.body);
	return { number: open.number, opened: false };
}

// A failure is a warning, since the next landing replaces a leftover.
export async function closeWorkspace(tick: Tick, dir: string, name: string) {
	try {
		await tick.landing.close(dir, name);
	} catch (error) {
		const [reason] = message(error).split("\n");
		tick.say(`could not remove workspace ${name} at ${dir}: ${reason}`);
	}
}

// Undefined when it halted, keeping the workspace for the next tick to replace once the halt closes. A halt of
// `settling` the publish of an already landed slice says so, not that the landing failed.
async function inWorkspace<T>(
	tick: Tick,
	number: number,
	base: string,
	id: string,
	work: (dir: string) => Promise<T>,
	settling = false,
) {
	const name = `factory-i${number}`;
	const dir = join(tick.workspaceCache, `i${number}`);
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

// A draft holds it unarmed. `seen` is the directory of transcripts the slice drew, and the body with those it moved
// shown.
type PullText = Pick<NewPull, "title" | "body"> & {
	draft: boolean;
	seen?: { dir: string; bodyWith(moved: readonly Moved[]): string };
};

// `body` wraps the writer's; `landed` are the issues the PR holds.
type Shown = {
	title: string;
	draft: boolean;
	body(written: string): string;
	landed: number[];
};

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

type Standing = { head: string; freed: boolean };

// (factory.md, Rules, Build: Stack review). A stack fix that landed as a draft is freed by the owner, and the review no
// longer holds it.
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

const titled = (title: string, draft: boolean) =>
	draft ? `${DRAFT_PREFIX}${title}` : title;

/** Arms only when every landed issue is low risk (factory.md, Rules, Policy: Risk). */
export async function armIfLow(
	tick: Tick,
	number: number,
	landed: readonly number[],
) {
	const held = await Promise.all(
		landed.map(async (n) => ({
			issue: await tick.forge.issue(n),
			data: dataOf(specCommentOf(await tick.forge.comments(n))?.body ?? ""),
		})),
	);
	if (mergesItself(held)) await tick.forge.arm(number);
}

// (factory.md, Rules, Landing and PRs: PRs).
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

/** Drafts the PR again when its review no longer holds, as after a restack clears it; frees and arms it once nothing holds it. */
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

// The forge's arm takes no expected head, so this read narrows the race.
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
	await writeEpic(
		tick,
		split.epic,
		unreviewed(await epicData(tick, split.epic)),
	);
	tick.say(`#${split.epic}'s batch PR moved as it was freed, drafted again`);
}

export const unreviewed = (data: Data): Data => ({
	...data,
	stackFix: data.stackFix && { ...data.stackFix, filed: undefined },
	stackReview: undefined,
	reviewHead: undefined,
	findings: undefined,
});

export async function epicData(tick: Tick, epic: number) {
	return dataOf(specCommentOf(await tick.forge.comments(epic))?.body ?? "");
}

const coversHead = (data: Data, head: string) => {
	const stack = stackReviewOf(data);
	return stack.kind === "settled" && stack.head === head;
};

async function writeEpic(tick: Tick, epic: number, data: Data) {
	const issue = await tick.forge.issue(epic);
	await writeSpec(tick, epic, stateOf(issue) ?? "in-progress", data);
}

// A review that covers `from` covers `to`, which follows it. Any other head records nothing, so the gate holds it.
async function carryReview(
	tick: Tick,
	split: Split | undefined,
	from: string | undefined,
	to: string,
) {
	if (!split || from === undefined) return;
	const data = await epicData(tick, split.epic);
	if (coversHead(data, from))
		await writeEpic(tick, split.epic, { ...data, reviewHead: to });
}

// A publish that settled adds its spend to the slice it follows, so a row covers the writer and the prover too.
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

const withSpend = (row: Spend, extra: Spend): Spend => ({
	...row,
	elapsedMs: row.elapsedMs + extra.elapsedMs,
	input: row.input + extra.input,
	output: row.output + extra.output,
	cacheRead: row.cacheRead + extra.cacheRead,
	cacheWrite: row.cacheWrite + extra.cacheWrite,
});

const GUARDS_FILE = "guards.json";

// A sandbox wrote `dir`, so only a regular file in it is read: a link there could name any file of the host. A
// malformed file costs the landing nothing.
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
export const isTexts = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every(isText);

const parsed = (text: string): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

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

// A sandbox wrote `dir`, so only regular files directly in it and in `scripts` are read: a link there could name any
// file of the host.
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

const isTiny = ({ publish, revisionBase }: Data, { tier }: Report) =>
	tier === "tiny" && !revisionBase && !publish?.concert;

// (factory.md, Rules, Landing and PRs: PRs). `report` is the build's merged with its publish's.
function pullText(
	issue: Issue,
	data: Data,
	report: Report,
	spend: readonly Spend[],
	views: { diff?: string; exports?: readonly ExportDelta[]; health?: Health },
) {
	const result = data.result;
	if (!result?.spec) throw new Error(`#${issue.number} holds no spec`);
	const landed = {
		issue: issue.number,
		spend,
		risk: riskOf(issue, result.risk),
		upheld: report.upheld,
		result,
		pr: report.prBody,
		notice: report.notice,
		interim: isInterim(report.upheld, data.attempts),
		reviewers: report.reviewers,
		touched: report.touched,
		guards: report.guardsDir ? guardsOf(report.guardsDir) : undefined,
		proof: report.proofDir ? proofOf(report.proofDir) : undefined,
		title: issue.title,
		...views,
	};
	return {
		title: result.spec.subject,
		body: pullBody(landed),
		draft: report.draft === true,
		seen: report.seenDir
			? {
					dir: report.seenDir,
					bodyWith: (moved: readonly Moved[]) => pullBody({ ...landed, moved }),
				}
			: undefined,
	};
}

// Every review's id, so reading reviews fetches no inline comments.
const NO_COMMENTS = Number.MAX_SAFE_INTEGER;

// Asks each official reviewer who requested changes, but a deleted one, to review again (factory.md, Rules, Landing and
// PRs: PRs).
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

// A hand push can ride the `opened` event the tour manager sent, which the check workflow passes unchecked by its sender. So the PR becomes a draft, which the forge refuses to merge, and the tick halts.
async function holdsPushed(
	tick: Tick,
	{ issue }: Entry,
	split: Split | undefined,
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
		`Look at the PR's head first: closing this issue lets the next tick ${
			split
				? `build #${issue.number} again on that head`
				: "push the landed commit to it again and rewrite its title"
		}.`,
	);
	return false;
}

// Only an open batch PR holds commits of others, so a lone PR and a batch's first push replace the branch. False when
// the batch PR's head moved.
async function pushBuild(
	tick: Tick,
	{ data }: Entry,
	dir: string,
	commit: string,
	branch: string,
	batch: Pull | undefined,
) {
	if (!batch) {
		await tick.forge.push(dir, commit, branch, "force");
		return true;
	}
	// A tick cut after its push resumes here.
	if (batch.sha === commit) return true;
	if (headMoved(data, batch.sha)) return false;
	return (await pushOnto(tick, dir, commit, batch)) !== "moved";
}

// No attempt is spent, and the recorded `head` stays, so the next build sees the move.
async function requeue(tick: Tick, { issue, data }: Entry, build: string) {
	// Data first, with `publish` kept: a tick cut before the label settles the publish again and lands here.
	await writeSpec(tick, issue.number, "ready-for-agent", {
		...data,
		...UNCONTINUED,
		// A failed check still to be told, or the mark that no review awaits an answer.
		checked: data.checked,
		concert: build,
		encore: build,
		failure: undefined,
		publish: data.publish,
	});
	await move(tick, issue.number, "ready-for-agent");
	tick.say(
		`#${issue.number}'s batch PR head moved, back to ready-for-agent to build on it`,
	);
}

// A lone PR shows its own text alone.
async function shownOf(
	tick: Tick,
	split: Split | undefined,
	{ issue }: Entry,
	subject: string,
	draft: boolean,
	open: Pull | undefined,
	commit: string,
): Promise<Shown> {
	if (split)
		return batched(tick, split, issue.number, subject, draft, open, commit);
	return {
		title: subject,
		draft,
		body: (written) => written,
		landed: [issue.number],
	};
}

// Undefined when it halted on a PR it opened whose head is not `commit`; "moved" when it pushed nothing.
async function publish(
	tick: Tick,
	entry: Entry,
	id: string,
	dir: string,
	commit: string,
	{ draft, seen, ...pull }: NewPull & Omit<PullText, "title" | "body">,
	split: Split | undefined,
) {
	const open = (await tick.forge.pulls()).find((p) => p.head === pull.head);
	if (!(await pushBuild(tick, entry, dir, commit, pull.head, split && open)))
		return "moved";
	await carryReview(tick, split, entry.data.revisionBase, commit);
	const shown = await shownOf(
		tick,
		split,
		entry,
		pull.title,
		draft,
		open,
		commit,
	);
	const title = titled(shown.title, shown.draft);
	const body = shown.body(pull.body);
	const { number, opened } = await openPull(
		tick.forge,
		{ ...pull, title, body },
		open,
	);
	if (
		opened &&
		!(await holdsPushed(tick, entry, split, number, commit, title, body))
	) {
		return undefined;
	}
	// The pictures are attached to the PR, so its body shows them once it exists.
	const moved = seen ? await attachMoved(tick.forge, seen.dir, number) : [];
	if (seen && moved.length)
		await tick.forge.editPull(number, title, shown.body(seen.bodyWith(moved)));
	// Answering before arming keeps a PR merged at once open for it; before recording lets a tick cut mid-answer answer
	// again. A fresh PR or a retried encore has no one to answer.
	const answers =
		!opened && !entry.data.conflict && entry.data.checked === undefined;
	if (entry.data.revisionBase && answers) await answer(tick, entry, id, number);
	await armFreed(tick, split, { number, head: pull.head, sha: commit }, shown);
	return number;
}

// One upload at a time: the forge answers 500 to two at once. A sandbox wrote `dir`, so only its regular files are read: a link there could name any file of the host.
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

// A slice whose review left `upheld` findings spends an attempt as a rejected one does, and while one is left the
// ticket is marked `unresolved`, for an encore to take them.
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
		told: undefined,
		failure: undefined,
		attempts: left ? (data.attempts ?? 0) + 1 : data.attempts,
		unresolved: isInterim(upheld, data.attempts) || undefined,
	});
	tick.say(
		`#${issue.number} is in review as PR #${pull}${isInterim(upheld, data.attempts) ? ", interim: its upheld findings go to the next attempt" : ""}`,
	);
}

type Landed = { commit: string } | { failed: CheckFailure } | "conflicted";

type CheckFailure = { commit: string; output: string };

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

async function landIn(
	tick: Tick,
	entry: Entry,
	id: string,
	dir: string,
	base: string,
	folds: boolean,
): Promise<Landed> {
	const { issue, data } = entry;
	const subject = data.result?.spec?.subject;
	if (subject === undefined) throw new Error(`#${issue.number} holds no spec`);
	if ((await tick.maestro.apply(id, dir)) === "conflicted") {
		if (data.revisionBase)
			throw new Error(`the revision ${id} conflicts in ${dir}`);
		return "conflicted";
	}
	const message = `${subject}\n\nRefs: #${issue.number}\n`;
	const merge = folds
		? await tick.landing.squash(dir, message)
		: await tick.landing.describe(dir, message);
	let commit = merge;
	// A slice whose cut commit cannot be read is checked too.
	if (!data.revisionBase && (await tick.maestro.base(id)) !== base) {
		const checked = await checkMerge(tick, issue, merge, dir, message);
		if ("failed" in checked) return checked;
		commit = checked.commit;
	}
	return { commit };
}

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

// Spends no attempt. False when it halted.
async function routeConflict(
	tick: Tick,
	entry: Entry,
	id: string,
	title: string,
	onto: string,
) {
	const { issue, data } = entry;
	const base = await tick.maestro.base(id);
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

// The encore is cut at the merge, with its attempts kept (factory.md, Rules, Landing and PRs).
const checkEncore = (
	data: Data,
	id: string,
	{ commit, output }: CheckFailure,
): Data => ({
	...data,
	...UNCONTINUED,
	concert: id,
	failure: `just check failed on the slice merged onto main:\n${output}`,
	encore: id,
	revisionBase: commit,
	checked: output,
});

const sayCheckFailed = (tick: Tick, number: number) =>
	tick.say(
		`#${number}'s slice failed just check on main, back to ready-for-agent`,
	);

// Label first: data first would leave a cut ticket `in-progress` with nothing to pick it up.
async function requeueLanding(
	tick: Tick,
	{ issue, data }: Entry,
	id: string,
	failed: CheckFailure,
) {
	await move(tick, issue.number, "ready-for-agent");
	const next = checkEncore(data, id, failed);
	await writeSpec(tick, issue.number, "ready-for-agent", next);
	sayCheckFailed(tick, issue.number);
}

// Data first: a tick cut before the label leaves the ticket `in-review`, where it is rebased again.
async function requeueRebase(
	tick: Tick,
	{ issue, data }: Entry,
	id: string,
	failed: CheckFailure,
) {
	const next = checkEncore(data, id, failed);
	await writeSpec(tick, issue.number, "ready-for-agent", next);
	await move(tick, issue.number, "ready-for-agent");
	sayCheckFailed(tick, issue.number);
}

// A revision folds into the commit it revises, but on a batch only into the child's own, or into the tick's merge for
// the child's conflict.
async function foldsInto(
	tick: Tick,
	{ issue, data }: Entry,
	split: Split | undefined,
) {
	const { revisionBase, conflict } = data;
	if (!revisionBase) return false;
	if (!split || conflict) return true;
	return tick.landing.isOwn(revisionBase, issue.number);
}

// A fresh slice lands on the current head, so it records that one.
async function startsOn(tick: Tick, entry: Entry, split: Split | undefined) {
	const { revisionBase } = entry.data;
	if (revisionBase) return { base: revisionBase, on: entry };
	const { base, head } = await startOf(tick, entry, split);
	return { base, on: { ...entry, data: { ...entry.data, head } } };
}

/** False when it halted, keeping the workspace. */
export async function land(tick: Tick, entry: Entry, id: string) {
	const { issue } = entry;
	const split = await splitOf(tick, issue);
	const { base, on } = await startsOn(tick, entry, split);
	const landed = await inWorkspace(tick, issue.number, base, id, async (dir) =>
		landIn(tick, on, id, dir, base, await foldsInto(tick, on, split)),
	);
	if (landed === undefined) return false;
	if (landed === "conflicted")
		return routeConflict(
			tick,
			on,
			id,
			on.data.result?.spec?.subject ?? "",
			base,
		);
	if ("failed" in landed) await requeueLanding(tick, on, id, landed.failed);
	else await recordLanding(tick, on, id, landed.commit);
	return true;
}

async function recordLanding(
	tick: Tick,
	{ issue, data }: Entry,
	id: string,
	commit: string,
) {
	// A cut slice start can leave the ticket in `ready-for-agent`, where the publish step would skip it.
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
 * The one way onto an open PR that others push to: it pushes only while the PR is at `pull.sha`.
 * @throws Error when the push fails with the head unchanged.
 */
export async function pushOnto(
	tick: Tick,
	dir: string,
	commit: string,
	pull: Pull,
) {
	try {
		await tick.forge.push(dir, commit, pull.head, { lease: pull.sha });
	} catch (error) {
		// A refused lease and any other failed push look alike, so the PR's head tells them apart.
		const now = (await tick.forge.pulls()).find((p) => p.head === pull.head);
		if (now?.sha === pull.sha) throw error;
		// The forge took the push and the connection dropped after: the commit landed.
		return now?.sha === commit ? commit : "moved";
	}
	return commit;
}

/**
 * Pushes only while the PR is still at the head the fix was cut at, once `recorded` has the commit. False when it
 * halted, keeping the workspace.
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
			return pushOnto(tick, dir, checked.commit, pull);
		},
	);
	return landed ?? false;
}

/**
 * A publish that did not settle ok, or that maestro no longer holds, falls back to the build's own report, spending no
 * attempt. False when the push or the PR halted, keeping the workspace (factory.md, Rules, Landing and PRs).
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
	return pullOfBuild(
		tick,
		entry,
		published,
		shown
			? {
					...built,
					prBody: shown.prBody,
					seenDir: shown.seenDir,
					guardsDir: shown.guardsDir,
					proofDir: shown.proofDir,
				}
			: built,
	);
}

async function running(tick: Tick, concert: string) {
	const listed = tick.concerts.find((c) => c.id === concert);
	if (listed) return listed.status === "running";
	return (await tick.maestro.running()).some((c) => c.id === concert);
}

// The Target's exports view: each touched package's index on the commit against its parent (scripts/shape.ts).
const exportsView = (tick: Tick, commit: string, touched: readonly string[]) =>
	Promise.all(
		packagesOf(touched).map(async (pkg) =>
			exportDelta(
				pkg,
				await tick.landing.source(`${commit}-`, indexOf(pkg)),
				await tick.landing.source(commit, indexOf(pkg)),
			),
		),
	);

// Each shrink-only baseline's count on the commit's parent and on the commit.
const baselinesView = (tick: Tick, commit: string) =>
	Promise.all(
		BASELINES.map(async (b) => ({
			name: b.name,
			before: countOf(b, await tick.landing.source(`${commit}-`, b.path)),
			after: countOf(b, await tick.landing.source(commit, b.path)),
		})),
	);

async function pullOfBuild(
	tick: Tick,
	entry: Entry,
	{ build, commit }: Publish,
	report: Report,
) {
	const { issue, data } = entry;
	const tour = await tick.maestro.concerts(
		tourOf(tick.milestone, issue.number),
		"all",
	);
	const diff = await tick.landing.diff(commit);
	const text = pullText(issue, data, report, await spendOf(tick, tour), {
		diff: isTiny(data, report) ? diff : undefined,
		exports:
			data.result?.spec?.exports && report.touched
				? await exportsView(tick, commit, report.touched)
				: undefined,
		health: {
			...suppressionsOf(diff),
			baselines: await baselinesView(tick, commit),
		},
	});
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
	if (pull === "moved") await requeue(tick, entry, build);
	else await record(tick, entry, build, pull, report.upheld);
	return true;
}

export type Republish = {
	base: string;
	recreate(dir: string): Promise<{ commit: string } | "conflicted" | "refused">;
	/** Runs just before the push. */
	before?(): Promise<void>;
};

/**
 * The commits that `recreate` refuses, or that conflict, push nothing, nor does a `pull` whose head moved, which gives
 * `"moved"`. False when it halted, keeping the workspace.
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
			const pushed = await pushOnto(tick, dir, checked.commit, pull);
			return pushed === "moved" ? pushed : checked;
		},
	);
	return done ?? false;
}

/**
 * A check that settles rejected sends the ticket to `ready-for-agent`, as a failed landing check does. A batch whose
 * commits conflict gives `"conflicted"`, for a restack.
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
	if (done === "moved") {
		tick.say(
			`#${issue.number}: PR #${pull.number} moved, so it is not rebased`,
		);
		return true;
	}
	if (typeof done === "string") return "conflicted";
	if ("failed" in done) {
		const data = { ...entry.data, head: split && pull.sha };
		await requeueRebase(tick, { ...entry, data }, id, done.failed);
		return true;
	}
	await carryReview(tick, split, pull.sha, done.commit);
	if (!pull.title.startsWith(DRAFT_PREFIX))
		await armIfLow(
			tick,
			pull.number,
			split ? [...childSectionsOf(pull.body).keys()] : [issue.number],
		);
	tick.say(`#${issue.number}: PR #${pull.number} fell behind main, rebased`);
	return true;
}
