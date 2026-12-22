import type { Composed } from "@maestro/core/config";
import { type HostSetup, hostSetup } from "@maestro/core/host";
import type {
	ConcertRecord,
	InstanceRecord,
	Records,
} from "@maestro/core/perform";
import {
	carriedStart,
	changeList,
	cutsFresh,
	ENCORE,
	type EncoreSetup,
	HOST_NAME,
	outdatedLanes,
	targetCommit,
} from "@maestro/host-repo";
import { messageOf } from "@maestro/ir";
import { shortIds } from "@maestro/render-text/live";
import { earlierWork } from "./changeset";
import { withValue } from "./config";
import { CliError, Diagnosed, encoreRefused, usageError } from "./output";
import type { Prepared } from "./prepare";
import type { Session } from "./session";

const SHORT_SHA = 8;

const ON = ["base", "result"] as const;
export type On = (typeof ON)[number];

export function onOf(text: string | undefined): On | undefined {
	const on = ON.find((o) => o === text);
	if (text !== undefined && on === undefined)
		throw usageError(
			`--on takes base or result, not '${text}'`,
			"Leave it out to start from the earlier change on the current commit",
		);
	return on;
}

export type Improvement = {
	row: ConcertRecord;
	/** What the operator asks, in their words. */
	words: string;
	on?: On;
};

// Only maestro writes it, and the host's schema checked it.
const recordedIn = ({ values }: Composed) =>
	(values[ENCORE] ?? {}) as Partial<EncoreSetup>;

/** The guidance `config` records, oldest first. */
export const guidanceOf = (config: Composed) =>
	recordedIn(config).guidance ?? [];

// A value from the encored concert's snapshot carries that concert's id.
const isTyped = ({ sources }: Composed, key: string) =>
	sources.some(
		({ path: [root, name], source }) =>
			root === "target" &&
			name === key &&
			source.layer === "flag" &&
			source.concert === undefined,
	);

const typedTarget = (config: Composed) =>
	["repo", "base", "seed"].find((key) => isTyped(config, key));

type Started = { start?: EncoreSetup["start"]; line?: string };

const named = (commit: string) => commit.slice(0, SHORT_SHA);

const clash = (files: readonly string[], commit: string) =>
	new Diagnosed([
		{
			code: "ENCORE.conflict",
			severity: "error",
			message: `the earlier change and commit ${named(commit)} both edit the same lines of ${files.length > 1 ? `${files.length} files: ` : ""}${changeList([...files])}`,
			hint: "Pass --on base to start from that commit, or --on result to start from the earlier code",
		},
	]);

// The starting code that the flags ask for, over the earlier work.
function flagged(config: Composed, on: On | undefined): On | undefined {
	const typed = typedTarget(config);
	if (typed && on === "result")
		throw usageError(
			`--on result and -c target.${typed} do not go together`,
			"Drop one of them",
		);
	return typed ? "base" : on;
}

async function plainly(setup: HostSetup, why: string): Promise<Started> {
	const commit = await targetCommit(setup);
	return commit ? { line: `commit ${named(commit)}, ${why}` } : {};
}

type Work = { version: string; of: ConcertRecord };

// An encore that recorded a start and made no changeset, as when it failed, stood on the work of a concert before it.
function workOf(
	store: Records,
	row: ConcertRecord,
	started: boolean,
): Work | undefined {
	const version = earlierWork(store, row);
	if (version !== undefined) return { version, of: row };
	if (!started || !row.encoreOf) return undefined;
	const parent = store.find(row.encoreOf);
	if (!parent)
		throw new CliError(
			`concert ${row.encoreOf}, whose result this encore would start from, was pruned\nPass --on base to start without the earlier change`,
		);
	return workOf(store, parent, started);
}

async function startOf(
	session: Session,
	store: Records,
	config: Composed,
	{ row, ...asked }: Improvement,
): Promise<Started> {
	const host = session.deps.hosts.find((h) => h.name === HOST_NAME);
	if (!host) return {};
	const setup = hostSetup(host, config, session.config.roots);
	const label = ({ id }: ConcertRecord) =>
		shortIds(store.ids()).label(id, false);
	const on = flagged(config, asked.on);
	if (on === "base") return plainly(setup, "without the earlier change");
	const work = workOf(store, row, recordedIn(config).start !== undefined);
	if (!work && on === "result")
		throw new CliError(
			`concert ${label(row)} made no changeset, so it has no earlier code to start from\nDrop --on result`,
		);
	if (!work)
		return plainly(setup, `as concert ${label(row)} made no changeset`);
	const start = await carriedStart(setup, work.version, on === undefined);
	if ("conflicts" in start) throw clash(start.conflicts, start.base);
	const onto = on === undefined ? "commit" : "its base";
	return {
		start,
		line: `the result of concert ${label(work.of)}, on ${onto} ${named(start.base)}`,
	};
}

// An encore that failed before its changeset leaves the rejection before it unanswered.
function rejectionOf(
	store: Records,
	row: ConcertRecord,
	{ rejected }: Partial<EncoreSetup>,
) {
	if (row.status === "rejected") return row.reason;
	const unanswered =
		row.status === "failed" && earlierWork(store, row) === undefined;
	return unanswered ? rejected : undefined;
}

/** `config` for a resume: a target typed on it wins over the start an encore recorded. */
export function resumedConfig({ deps }: Session, config: Composed): Composed {
	const { start, ...rest } = recordedIn(config);
	return start && typedTarget(config)
		? withValue(config, deps.hosts, {
				key: ENCORE,
				value: rest,
				by: "maestro resume",
			})
		: config;
}

/**
 * Of the instances a resume of `concert` keeps, the names of those whose lane holds older files than a fresh lane would.
 * None when that cannot be told: the resume then fails where a lane needs it.
 */
export async function onOlderFiles(
	{ deps, config: { roots } }: Session,
	{ ir, config }: Pick<Prepared, "ir" | "config">,
	concert: string,
	kept: readonly InstanceRecord[],
): Promise<string[]> {
	const host = deps.hosts.find((h) => h.name === HOST_NAME);
	if (!host) return [];
	const setup = hostSetup(host, config, roots);
	return outdatedLanes(setup, ir, concert, kept).catch(() => []);
}

/** The config an encore of `row` performs under, its guidance and starting code kept in it, and a line naming that code. */
export async function improvedConfig(
	session: Session,
	store: Records,
	{ ir, config }: Prepared,
	improvement: Improvement,
): Promise<{ config: Composed; startsFrom?: string }> {
	const { row, words } = improvement;
	const { hosts } = session.deps;
	const running = store.chainRunning(row.id);
	if (running) throw encoreRefused(running);
	if (improvement.on && !cutsFresh(ir))
		throw usageError(
			"--on has nothing to pick: no lane of the composition starts at the target's base",
			"Drop --on",
		);
	const { start, line }: Started = cutsFresh(ir)
		? await startOf(session, store, config, improvement).catch((error) => {
				if (error instanceof CliError || error instanceof Diagnosed)
					throw error;
				throw new CliError(messageOf(error));
			})
		: {};
	const earlier = row.encoreOf ? recordedIn(config) : {};
	const rejected = rejectionOf(store, row, earlier);
	const value: EncoreSetup = {
		guidance: [...(earlier.guidance ?? []).filter((g) => g !== words), words],
		...(rejected && { rejected }),
		...(start && { start }),
	};
	return {
		config: hosts.some((h) => h.name === HOST_NAME)
			? withValue(config, hosts, { key: ENCORE, value, by: "maestro encore" })
			: config,
		startsFrom: line,
	};
}
