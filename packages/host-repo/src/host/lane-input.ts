import { existsSync } from "node:fs";
import type {
	HostContext,
	HostInstance,
	HostNodeResult,
} from "@maestro/core/host";
import { MAESTRO_TYPE, type Ports } from "@maestro/ir";
import {
	DEFAULT_BASE,
	type Lane,
	type Seed,
	type Version,
} from "../lane/index";
import { type Bind, canOverlay } from "../sandbox/index";
import {
	LANE_PORT,
	LANE_TYPE,
	type LaneInput,
	type PrepareSpec,
	type RepoSetup,
	WORKING_COPY,
} from "./config";
import type { Live } from "./live";
import { pathBinds, runLines, type Sandboxed, tailOf } from "./run-lines";
import type { TargetStore } from "./store";

export const baseOf = (setup: RepoSetup, base?: string) =>
	base ?? setup.target?.base ?? DEFAULT_BASE;

export function seedOf(setup: RepoSetup): Seed | undefined {
	const seed = setup.target?.seed;
	if (seed === undefined) return undefined;
	return seed === WORKING_COPY
		? { kind: "working-copy" }
		: { kind: "patch", patch: seed.patch, base: baseOf(setup) };
}

const LISTED_CHANGES = 10;
const PREPARE = "target.prepare";

export const versionAt = (concert: string, { id }: HostInstance): Version =>
	`${concert}.${id}`;

export function laneVersion(value: unknown): Version {
	if (typeof value !== "string")
		throw new Error(
			"input 'lane' is not a lane version. Wire it from a node's 'lane' output, or pass a lane ref",
		);
	return value;
}

type InstanceLane = { lane: Lane; read: boolean };

// `value` is the `lane` input, a version, for every mode but `fresh`.
async function openLane(
	store: TargetStore,
	setup: RepoSetup,
	input: LaneInput,
	value: unknown,
	at: Version,
): Promise<InstanceLane> {
	if (input.mode === "fresh") {
		const start = setup.encore?.start;
		const from =
			input.base ??
			(start && { kind: "start" as const, ...start }) ??
			seedOf(setup) ??
			baseOf(setup);
		return { lane: await store.lanes.fresh(from, at), read: false };
	}
	const version = laneVersion(value);
	if (input.mode === "extend")
		return { lane: await store.lanes.extend(version, at), read: false };
	const read = input.mode === "read";
	const open = read ? store.lanes.read : store.lanes.fork;
	return { lane: await open(version, at), read };
}

type InstanceRun = {
	concert: string;
	instance: HostInstance;
	live: Live;
	emit: HostContext["emit"];
};

export function changeList(files: string[]): string {
	const more = files.length - LISTED_CHANGES;
	const named = files.slice(0, LISTED_CHANGES).join(", ");
	return more > 0 ? `${named} and ${more} more` : named;
}

// The cache is overlaid and named in its variable only when the host path exists and bwrap can overlay; else the lines run without it.
async function prepare(
	lane: Lane,
	setup: RepoSetup,
	{ cache, ...spec }: PrepareSpec,
	run: InstanceRun,
) {
	const s = sandboxed(lane, setup, run.live);
	if (cache && existsSync(cache.path) && canOverlay()) {
		s.overlays = [{ src: cache.path, dst: cache.at }];
		spec.env = { ...spec.env, [cache.env]: cache.at };
	}
	const { outcome, reason } = await runLines(s, PREPARE, spec, {
		start: (start) => run.emit({ kind: "prepare", ...start }),
		end: ({ output, ...end }) =>
			run.emit({ kind: "prepare", ...end, tail: tailOf(output) }),
	});
	if (outcome !== "ok") throw new Error(reason);
	const changed = await lane.changes();
	if (changed.length)
		throw new Error(
			`${PREPARE} changed lane content: ${changeList(changed)}. Ignore those paths, or keep ${PREPARE} from writing them`,
		);
}

// The lane is dropped unless the result carries it, so a failed, cancelled or `read` instance leaves none.
export async function withLane(
	store: TargetStore,
	setup: RepoSetup,
	input: LaneInput,
	value: unknown,
	run: InstanceRun,
	body: (lane: InstanceLane) => Promise<HostNodeResult>,
): Promise<HostNodeResult> {
	const version = versionAt(run.concert, run.instance);
	const lane = await openLane(store, setup, input, value, version);
	const spec = setup.target?.prepare;
	let kept = false;
	try {
		if (spec && lane.lane.checkedOut)
			await prepare(lane.lane, setup, spec, run);
		const result = await body(lane);
		kept = result.outputs?.lane === version;
		return result;
	} finally {
		if (!kept) lane.lane.discard();
	}
}

export const readOnlyBinds = (lane: Lane, ...paths: string[][]): Bind[] => [
	...lane.readOnly,
	...pathBinds(...paths),
];

export const sandboxed = (
	lane: Lane,
	setup: RepoSetup,
	live: Live,
): Sandboxed => ({
	dir: lane.dir,
	base: lane.base,
	path: setup.path,
	readOnly: readOnlyBinds(lane, setup.readOnly),
	writable: [...lane.writable],
	renew: () => lane.renew(),
	overlays: [],
	live,
	log: [],
});

export const LANE_SCHEMA = { [MAESTRO_TYPE]: LANE_TYPE, type: "string" };

export const lanePorts = (input: LaneInput): { in: Ports; out: Ports } => ({
	in: input.mode === "fresh" ? {} : { [LANE_PORT]: LANE_SCHEMA },
	out: input.mode === "read" ? {} : { [LANE_PORT]: LANE_SCHEMA },
});
