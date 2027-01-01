import type { Composed } from "@maestro/core/config";
import { type Encore, type HostSetup, hostSetup } from "@maestro/core/host";
import type {
	ConcertRecord,
	InstanceRecord,
	Records,
} from "@maestro/core/perform";
import {
	carriedStart,
	changeList,
	cutsFresh,
	HOST_NAME,
	outdatedLanes,
	targetCommit,
} from "@maestro/host-repo";
import { messageOf } from "@maestro/ir";
import { shortIds } from "@maestro/render-text/live";
import { earlierWork } from "./changeset";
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

/** Whether a target is typed on the encore or resume `config` is for, which wins over the start an encore recorded. */
export const typesTarget = (config: Composed) =>
	typedTarget(config) !== undefined;

type Started = Pick<Encore, "start"> & { line?: string };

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
	const work = workOf(store, row, store.encore(row.id)?.start !== undefined);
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
	rejected: string | undefined,
) {
	if (row.status === "rejected") return row.reason || undefined;
	const unanswered =
		row.status === "failed" && earlierWork(store, row) === undefined;
	return unanswered ? rejected : undefined;
}

/**
 * Of the instances a resume of `concert` keeps, the names of those whose lane holds older files than a fresh lane would.
 * None when that cannot be told: the resume then fails where a lane needs it.
 */
export async function onOlderFiles(
	{ deps, config: { roots } }: Session,
	{ ir, config }: Pick<Prepared, "ir" | "config">,
	resumed: {
		concert: string;
		kept: readonly InstanceRecord[];
		start: unknown;
	},
): Promise<string[]> {
	const host = deps.hosts.find((h) => h.name === HOST_NAME);
	if (!host) return [];
	const setup = hostSetup(host, config, roots);
	return outdatedLanes(setup, { ir, ...resumed }).catch(() => []);
}

/** What the encore of `row` is asked, and a line naming the code it starts from. */
export async function askedEncore(
	session: Session,
	store: Records,
	{ ir, config }: Prepared,
	improvement: Improvement,
): Promise<{ encore: Encore; startsFrom?: string }> {
	const { row, words } = improvement;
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
	const earlier = store.encore(row.id);
	const before = earlier?.guidance ?? [];
	return {
		encore: {
			of: row.id,
			guidance: [...before.filter((g) => g !== words), words],
			rejected: rejectionOf(store, row, earlier?.rejected),
			start,
		},
		startsFrom: line,
	};
}
