// The life of a Renovate PR that bumps a harness (factory.md, Rules, Landing and PRs: Harness bumps).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Pull } from "../../.maestro/forge";
import { isJson } from "../../.maestro/json";
import { pullsOf, RELEASE } from "../bump-harness";
import { HARNESSES, type HarnessName, pinOf } from "../record-fixtures";
import { keyOf, type Read, readsOf, type Subject } from "./bump-reads";
import {
	begin,
	isBumping,
	type Run,
	type RunState,
	stateOf,
} from "./bump-runs";
import { bumpNotesTour, startBumpNotes } from "./concerts";
import type { Result } from "./maestro";
import { closeWorkspace, isTexts, pushOnto } from "./publish";
import { continued, inert, section } from "./route";
import { fenced, message } from "./text";
import { BASE, type Tick } from "./tick";

const MIN_AGE_DAYS = 3;
const DAY_MS = 24 * 60 * 60_000;
const RUN_MARKER = "<!-- maestro-tm-bump -->";

type Release = Pick<Subject, "harness" | "version">;

type Bump = {
	harness: HarnessName;
	/** The release the PR pins. */
	version: string;
	/** The release `main` pins. */
	from: string;
	pull: Pull;
};

async function pinAt(tick: Tick, commit: string, harness: HarnessName) {
	return pinOf((await tick.landing.source(commit, "mise.toml")) ?? "", harness);
}

// A PR that fails must not keep the tick from its other work, so its error is only said. Ends once `work` returns true.
async function eachBump(tick: Tick, work: (bump: Bump) => Promise<boolean>) {
	const pulls = (await tick.forge.pulls()).filter((p) => p.base === BASE);
	const found = HARNESSES.flatMap((harness) =>
		pullsOf(harness, pulls).map((pull) => ({ harness, pull })),
	);
	for (const { harness, pull } of found) {
		try {
			const from = await pinAt(tick, tick.main, harness);
			const version = await pinAt(tick, pull.sha, harness);
			if (version !== from && (await work({ harness, version, from, pull })))
				return true;
		} catch (error) {
			tick.say(`PR #${pull.number} of ${harness}: ${message(error)}`);
		}
	}
	return false;
}

const nameOf = ({ harness, version }: Release) => `\`${harness}\` ${version}`;

// Posts what became of a bump, unless the newest such comment says it already.
async function report(tick: Tick, { pull }: Bump, lines: string[]) {
	const body = [RUN_MARKER, "", ...lines].join("\n");
	const newest = (await tick.forge.comments(pull.number)).findLast(
		(c) => c.author === tick.login && c.body.startsWith(RUN_MARKER),
	);
	if (newest?.body.trim() !== body.trim())
		await tick.forge.comment(pull.number, body);
}

const heldLines = (bump: Bump) => [
	`### Maestro holds ${nameOf(bump)} for you`,
	"",
	"The release passed the adapter's tests and the live tests, and this PR holds its new fixtures in one signed commit.",
	"",
	"It is held because a new release can change what maestro does in ways that no test shows. Read the notes and the diff. **Your merge approves it.**",
];

type Failure = Extract<RunState, { outcome: "failed" | "died" }>;

function failureLines(bump: Bump, failure: Failure) {
	const at = failure.step ? ` at the step \`${failure.step}\`` : "";
	const { harness, pull } = bump;
	return [
		`### The test of ${nameOf(bump)} failed${at}`,
		"",
		`It tested commit ${pull.sha} and pushed nothing.`,
		"",
		failure.outcome === "died"
			? "The run ended with no result, as after a restart of the machine."
			: fenced(inert(failure.text)),
		"",
		`Maestro does not try this commit again. Run \`just bump-harness ${harness}\`, or have Renovate rebase the PR.`,
	];
}

// One commit past `main`'s history, signed by the tour manager: only a bump that passed leaves that.
const isTested = async ({ landing, main, bumps }: Tick, { pull }: Bump) =>
	// `<head>-` names the head's parents.
	!(await landing.behind(main, `${pull.sha}-`)) &&
	(await bumps.signed(pull.sha));

async function rebaseHeld(tick: Tick, bump: Bump) {
	const { harness, pull } = bump;
	const name = `factory-bump-${harness}`;
	const dir = join(tick.workspaceCache, `bump-${harness}`);
	try {
		await tick.landing.open(dir, name, tick.main);
		const rebased = await tick.landing.rebase(dir, pull.sha, tick.main);
		if (rebased === "conflicted")
			return tick.say(
				`PR #${pull.number} of ${harness} conflicts with main, so it waits for Renovate`,
			);
		const pushed = await pushOnto(tick, dir, rebased.commit, pull);
		tick.say(
			pushed === "moved"
				? `PR #${pull.number} of ${harness} moved, so it is not rebased`
				: `PR #${pull.number} of ${harness} fell behind main, rebased`,
		);
	} finally {
		await closeWorkspace(tick, dir, name);
	}
}

async function hold(tick: Tick, bump: Bump) {
	await report(tick, bump, heldLines(bump));
	if (await tick.landing.behind(bump.pull.sha, tick.main))
		await rebaseHeld(tick, bump);
}

async function isOldEnough(tick: Tick, { harness, version }: Bump) {
	const releases = await tick.tools.releases(harness);
	const published = releases.find((r) => r.version === version)?.published;
	if (published === undefined) {
		tick.say(`${harness} ${version} has no publish date, so no bump starts`);
		return false;
	}
	return tick.now() - published >= MIN_AGE_DAYS * DAY_MS;
}

async function startDue(tick: Tick, bump: Bump, run: Run) {
	if (isBumping(run) || !(await isOldEnough(tick, bump))) return false;
	begin(run, tick.now());
	tick.bumps.start(run);
	tick.say(
		`testing ${bump.harness} ${bump.version} of PR #${bump.pull.number}`,
	);
	return true;
}

// Whether it started a bump.
async function follow(tick: Tick, bump: Bump, mayStart: boolean) {
	const { harness, pull } = bump;
	const run = { cache: tick.workspaceCache, harness, commit: pull.sha };
	const state = stateOf(run, tick.now());
	if (state.outcome === "running") return false;
	// The PR can move after the tick listed it: by Renovate, or by the push of a bump whose end nothing confirmed.
	if ((await tick.forge.head(pull.head)) !== pull.sha) return false;
	if (await isTested(tick, bump)) {
		await hold(tick, bump);
		return false;
	}
	if (state.outcome === "failed" || state.outcome === "died") {
		await report(tick, bump, failureLines(bump, state));
		return false;
	}
	return mayStart && startDue(tick, bump, run);
}

/** Takes each harness PR one step on. The tick always goes on, since a bump runs outside it. */
export async function followBumps(tick: Tick) {
	await settleReads(tick);
	// A bump just started may not hold its lock yet, so a second PR of its harness waits for a later tick.
	const started = new Set<HarnessName>();
	await eachBump(tick, async (bump) => {
		await tellNoNotes(tick, bump);
		if (await follow(tick, bump, !started.has(bump.harness)))
			started.add(bump.harness);
		return false;
	});
	return true;
}

const subjectOf = ({ harness, version, pull }: Bump): Subject => ({
	harness,
	version,
	pull: pull.number,
});

const notesMarker = ({ harness, version }: Release) =>
	`<!-- maestro-tm-bump-notes ${harness} ${version} -->`;

const isNoted = async ({ forge, login }: Tick, subject: Subject) =>
	(await forge.comments(subject.pull)).some(
		(c) => c.author === login && c.body.startsWith(notesMarker(subject)),
	);

const postNotes = ({ forge }: Tick, subject: Subject, lines: string[]) =>
	forge.comment(
		subject.pull,
		[
			notesMarker(subject),
			"",
			`### Release notes of ${nameOf(subject)}`,
			"",
			...lines,
		].join("\n"),
	);

const unreadLines = (why: string) => [
	`Maestro has no valid read of them: ${inert(why)}`,
	"",
	"Read the notes yourself before you merge.",
];

// The release notes in the body Renovate writes, from their heading to the PR's configuration.
function notesIn({ body }: Pull) {
	const start = body.indexOf("### Release Notes");
	if (start === -1) return undefined;
	const end = body.lastIndexOf("### Configuration");
	return body.slice(start, end > start ? end : undefined);
}

const bullets = (items: readonly string[]) =>
	items.map((i) => `- ${continued(inert(i), "  ")}`);

function readLines({ status, reason, outputs }: Result) {
	if (status !== "ok")
		return unreadLines(`it settled ${status}, ${reason ?? "no reason given"}.`);
	const { owner, adopt, unread } = isJson(outputs.read) ? outputs.read : {};
	if (!isTexts(owner) || !isTexts(adopt) || !isTexts(unread))
		return unreadLines("its answer is malformed.");
	return [
		...section(
			"Missing or cut short",
			unread.map((version) => `- ${inert(version)}`),
		),
		...section(
			"Needs you",
			owner.length ? bullets(owner) : ["Nothing the notes say."],
		),
		...section("Worth adopting", bullets(adopt)),
	];
}

async function tellNoNotes(tick: Tick, bump: Bump) {
	const subject = subjectOf(bump);
	if (notesIn(bump.pull)) return;
	// Its answer is posted under the same marker, once per release.
	if (readsOf(tick.workspaceCache).has(subject)) return;
	if (await isNoted(tick, subject)) return;
	await postNotes(
		tick,
		subject,
		unreadLines("this PR holds no release notes."),
	);
}

async function settledLines({ maestro }: Tick, id: string) {
	return (await maestro.has(id))
		? readLines(await maestro.result(id))
		: unreadLines("maestro no longer holds it.");
}

async function settleStarted(tick: Tick, read: Read, id: string) {
	if ((await tick.maestro.running()).some((c) => c.id === id)) return;
	// A tick cut short after the comment left the file.
	if (!(await isNoted(tick, read)))
		await postNotes(tick, read, await settledLines(tick, id));
	readsOf(tick.workspaceCache).drop(read);
}

// The start of `read` was cut short or refused, so its concert may be recorded, still to come, or never to come.
async function recoverRead(tick: Tick, read: Read) {
	// Asked before the list: a launch that ends between the two has recorded its concert by then, or never will.
	const launching = await tick.maestro.isPerforming(read.tour);
	const [concert] = await tick.maestro.concerts(read.tour);
	const reads = readsOf(tick.workspaceCache);
	if (concert) {
		reads.keep({ ...read, concert: concert.id });
		await settleStarted(tick, read, concert.id);
	} else if (!launching) reads.drop(read);
}

const settleRead = (tick: Tick, read: Read) =>
	read.concert === undefined
		? recoverRead(tick, read)
		: settleStarted(tick, read, read.concert);

// Posts each settled read on the PR it was started for, whatever that PR pins by now.
async function settleReads(tick: Tick) {
	const reads = readsOf(tick.workspaceCache);
	for (const file of reads.list()) {
		try {
			await settleRead(tick, reads.at(file));
		} catch (error) {
			tick.say(`the notes read ${file}: ${message(error)}`);
		}
	}
}

// Every release after `main`'s up to the PR's, oldest first.
async function releasesIn(tick: Tick, { harness, version, from }: Bump) {
	const { order } = Bun.semver;
	const listed = (await tick.tools.releases(harness))
		.map((r) => r.version)
		.filter((v) => RELEASE.test(v) && order(v, from) > 0)
		.filter((v) => order(v, version) < 0);
	return [...listed.sort(order), version];
}

// Whether the read started, which fills the second slot.
async function startRead(tick: Tick, bump: Bump) {
	const { harness, version, pull } = bump;
	const subject = subjectOf(bump);
	const reads = readsOf(tick.workspaceCache);
	const text = notesIn(pull);
	if (!text || reads.has(subject) || (await isNoted(tick, subject)))
		return false;
	const releases = await releasesIn(tick, bump);
	const notes = join(tick.snapshotDir, `bump-notes-${harness}-${version}.md`);
	writeFileSync(notes, text);
	const tour = bumpNotesTour(tick.milestone, keyOf(subject));
	const read = { ...subject, tour };
	reads.keep(read);
	const input = { harness, version, releases, notes, tour };
	const id = await startBumpNotes(tick, input);
	if (id instanceof Error) {
		await postNotes(
			tick,
			subject,
			unreadLines(`the read did not start.\n\n${fenced(inert(id.message))}`),
		);
		return false;
	}
	reads.keep({ ...read, concert: id });
	tick.say(`reading the notes of ${harness} ${version}: concert ${id}`);
	return true;
}

/** Starts the read of one harness PR's release notes. False when it did, so the tick ends. */
export const readBumpNotes = async (tick: Tick) =>
	!(await eachBump(tick, (bump) => startRead(tick, bump)));
