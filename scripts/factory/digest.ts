// The life of a day's digest, from active to settled (docs/agents/factory.md, Rules, Daily digest).
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isJson } from "../../.maestro/json";
import { dateOf, digestDay, yesterday } from "../digest-day";
import { digestTour, leftOn, startDigest } from "./concerts";
import { message } from "./text";
import type { Deps, Tick } from "./tick";

const DUE_HOUR = 7;

type Day =
	| { state: "active" }
	// Written before the launch, so a tick cut during it never starts a second digest.
	| { state: "starting" }
	| { state: "started"; concert: string }
	// Its page waits for a push, where the tick has a pages repository.
	| { state: "copied"; concert: string }
	| { state: "pushed"; concert: string }
	// It gets no page.
	| { state: "closed" };

/** Each day by its date. `set` writes the file before it changes what `get` gives. */
export type Days = {
	dir: string;
	get: (date: string) => Day | undefined;
	set: (date: string, day: Day) => void;
	all: () => [string, Day][];
};

export const digestDirOf = (env: NodeJS.ProcessEnv) =>
	join(
		env.XDG_DATA_HOME || join(homedir(), ".local/share"),
		"maestro-factory",
		"digests",
	);

// Renamed into place, so that a cut tick leaves no half of a file.
function replace(file: string, write: (next: string) => void) {
	write(`${file}.new`);
	renameSync(`${file}.new`, file);
}

function dayIn(value: unknown): Day | undefined {
	const { state, concert } = isJson(value) ? value : {};
	if (state === "active" || state === "starting" || state === "closed")
		return { state };
	if (
		(state === "started" || state === "copied" || state === "pushed") &&
		typeof concert === "string"
	)
		return { state, concert };
	return undefined;
}

function parsed(text: string) {
	const doc: unknown = JSON.parse(text);
	if (!isJson(doc)) throw new Error("it holds no days");
	return new Map(
		Object.entries(doc).map(([date, value]) => {
			const day = dayIn(value);
			if (!day) throw new Error(`its day ${date} has no known state`);
			return [date, day];
		}),
	);
}

function daysIn(dir: string, file: string): Days {
	const days = existsSync(file)
		? parsed(readFileSync(file, "utf8"))
		: new Map<string, Day>();
	return {
		dir,
		get: (date) => days.get(date),
		set(date, day) {
			const next = Object.fromEntries([...days, [date, day]]);
			mkdirSync(dir, { recursive: true });
			replace(file, (to) => writeFileSync(to, JSON.stringify(next, null, 2)));
			days.set(date, day);
		},
		all: () => [...days],
	};
}

/** Marks today as active. Undefined, once said, when the file of days cannot be read or written. */
export function markActive(
	{ now, say }: Pick<Deps, "now" | "say">,
	dir: string,
): Days | undefined {
	const file = join(dir, "days.json");
	try {
		const days = daysIn(dir, file);
		const today = dateOf(new Date(now()));
		if (!days.get(today)) days.set(today, { state: "active" });
		return days;
	} catch (error) {
		say(
			`no digest starts, since the file of days ${file} cannot be used: ${message(error)}\nMend it, or remove it to start with no days`,
		);
		return undefined;
	}
}

// What a launch that gave no id left: undefined when it left neither a concert nor a live process.
async function leftBy(tick: Tick, date: string): Promise<Day | undefined> {
	const found = await leftOn(tick, digestTour(date));
	if (found === "none") return undefined;
	return found === "launching"
		? { state: "starting" }
		: { state: "started", concert: found.id };
}

async function recover(tick: Tick, days: Days, date: string) {
	const left = await leftBy(tick, date);
	days.set(date, left ?? { state: "closed" });
	if (!left)
		tick.say(
			`the start of the digest of ${date} was cut and left no concert, so the day gets no digest`,
		);
}

// Where the page of settled digest `id` is, or why it has none.
async function pageOf({ maestro }: Tick, id: string) {
	if (!(await maestro.has(id)))
		return { why: "was pruned before its page was copied" };
	const { status, reason } = await maestro.result(id);
	if (status !== "ok")
		return { why: `settled ${status}: ${reason ?? "no reason given"}` };
	const page = await maestro.page(id);
	return page === undefined
		? { why: "drew no page, since the day was quiet" }
		: { page };
}

const pageFile = ({ dir }: Days, date: string) => join(dir, `${date}.html`);

async function settle(tick: Tick, days: Days, date: string, concert: string) {
	if ((await tick.maestro.running()).some((c) => c.id === concert)) return;
	const { page, why } = await pageOf(tick, concert);
	if (page === undefined) {
		days.set(date, { state: "closed" });
		return tick.say(`the digest of ${date}, concert ${concert}, ${why}`);
	}
	const file = pageFile(days, date);
	replace(file, (to) => copyFileSync(page, to));
	days.set(date, { state: "copied", concert });
	tick.say(`the digest of ${date} is ${file}`);
}

// The newest day goes first, since the owner waits for it. One limit holds for all.
async function pushCopied({ pages, say }: Tick, days: Days) {
	if (!pages) return;
	const limit = pages.limit();
	const newestFirst = days.all().sort(([a], [b]) => b.localeCompare(a));
	for (const [date, day] of newestFirst) {
		if (day.state !== "copied") continue;
		if (limit.aborted) return;
		try {
			const path = await pages.push(pageFile(days, date), limit);
			days.set(date, { ...day, state: "pushed" });
			say(`pushed the digest of ${date} as ${path}`);
		} catch (error) {
			say(`the push of the digest of ${date} failed: ${message(error)}`);
		}
	}
}

/** Takes each digest already started one step on, then pushes the copied days. The tick always goes on, since a digest is a report and not work. */
export async function settleDigests(tick: Tick) {
	const { days } = tick;
	if (!days) return true;
	for (const [date, day] of days.all()) {
		try {
			if (day.state === "starting") await recover(tick, days, date);
			if (day.state === "started") await settle(tick, days, date, day.concert);
		} catch (error) {
			tick.say(`the digest of ${date}: ${message(error)}`);
		}
	}
	await pushCopied(tick, days);
	return true;
}

// @throws Error with the gatherer's reason.
async function gather(tick: Tick, date: string) {
	const { forge, maestro, milestone, now, say } = tick;
	const out: string[] = [];
	const err: string[] = [];
	const code = await digestDay(["--date", date, "--milestone", milestone], {
		forge,
		maestro,
		now,
		out: (line) => out.push(line),
		err: (line) => err.push(line),
	});
	if (code !== 0) throw new Error(err.join("\n"));
	for (const line of err) say(line);
	return out.join("\n");
}

async function start(tick: Tick, days: Days, date: string) {
	const file = join(tick.snapshotDir, `digest-${date}.json`);
	writeFileSync(file, await gather(tick, date));
	days.set(date, { state: "starting" });
	try {
		const concert = await startDigest(tick, date, file);
		days.set(date, { state: "started", concert });
		tick.say(`drawing the digest of ${date}: concert ${concert}`);
	} catch (error) {
		tick.say(`the digest of ${date} did not start: ${message(error)}`);
		// A launch can fail after it recorded its concert, and that day must get no second one.
		days.set(date, (await leftBy(tick, date)) ?? { state: "active" });
	}
}

/** Whether a digest launches or runs, which the tick's list of concerts, older than its days, may not show. */
export async function isDrawing({ days, maestro }: Tick) {
	const all = days?.all().map(([, day]) => day) ?? [];
	if (all.some(({ state }) => state === "starting")) return true;
	const started = all.flatMap((d) => (d.state === "started" ? d.concert : []));
	if (!started.length) return false;
	return (await maestro.running()).some(({ id }) => started.includes(id));
}

/** Settles the started digests, then starts the one of the day before once it is due. False when it did. */
export async function digestStep(tick: Tick) {
	await settleDigests(tick);
	if (await isDrawing(tick)) return true;
	const { days } = tick;
	const date = yesterday(tick.now());
	const isDue = () => days?.get(date)?.state === "active";
	if (!days || !isDue() || new Date(tick.now()).getHours() < DUE_HOUR)
		return true;
	try {
		await start(tick, days, date);
	} catch (error) {
		tick.say(`the digest of ${date} did not start: ${message(error)}`);
	}
	return isDue();
}
