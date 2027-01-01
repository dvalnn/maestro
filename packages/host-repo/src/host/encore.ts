import type { HostInstance, HostSetup } from "@maestro/core/host";
import {
	type Ir,
	indexGraph,
	isPlainObject,
	parseExpansion,
} from "@maestro/ir";
import { type Carried, type Clash, revisionOf } from "../lane/index";
import { repoSetup, requireTarget } from "./config";
import { baseOf, seedOf } from "./lane-input";
import {
	findSession,
	type Latest,
	latestOf,
	openTarget,
	type Session,
} from "./store";
import { hasTurn } from "./turn";

// The group kind whose iterations an encore's instance matches by the last one, not by its own key.
const LOOP = "loop";

export const keysOf = (instance: HostInstance) =>
	parseExpansion(instance.expansion) ?? [];

// A key is an item's position or `parMap` key, so an extra item with none kept matches nothing.
function matches(latest: Latest, instance: HostInstance, keys: string[]) {
	return (
		latest.node === instance.node.id &&
		latest.keys.length === keys.length &&
		keys.every((k, i) => instance.groups[i] === LOOP || latest.keys[i] === k)
	);
}

function later(a: Latest, b: Latest, groups: HostInstance["groups"]): number {
	for (const [i, kind] of groups.entries()) {
		const by = kind === LOOP ? Number(b.keys[i]) - Number(a.keys[i]) : 0;
		if (by !== 0) return by;
	}
	return 0;
}

/** The counterpart is the instance of the same node at the same keys, in a loop its last iteration. */
export function counterpartSession(
	root: string,
	encore: string,
	instance: HostInstance,
	runtime: { harness: string; profile: string },
): { session: Session; job?: string } | { fresh: string } {
	const keys = keysOf(instance);
	const [found] = latestOf(root, encore)
		.filter((latest) => matches(latest, instance, keys))
		.sort((a, b) => later(a, b, instance.groups));
	if (!found)
		return { fresh: `concert ${encore} kept no session of '${instance.id}'` };
	const session = findSession(root, found.session);
	if (!session)
		return {
			fresh: `session ${found.session} is gone from the store: its concert was pruned`,
		};
	if (session.harness !== runtime.harness)
		return {
			fresh: `session ${session.id} runs on harness '${session.harness}', and profile ${runtime.profile} on '${runtime.harness}'`,
		};
	if (!hasTurn(session))
		return { fresh: `session ${session.id} has no settled turn to continue` };
	return { session, job: found.job };
}

/** Whether another instance of `concert` took session `id` up, so that session was told an encore's guidance. */
export const heardIn = (
	root: string,
	concert: string,
	id: string,
	instance: HostInstance,
) =>
	latestOf(root, concert).some(
		(l) =>
			l.session === id &&
			!(
				l.node === instance.node.id &&
				l.keys.join("\0") === keysOf(instance).join("\0")
			),
	);

// Whether `node` cuts a fresh lane at the target's base or seed.
function cutsAtTarget(node: Ir["nodes"][number] | undefined): boolean {
	const config = node && "config" in node ? node.config : undefined;
	const lane = isPlainObject(config) ? config.lane : undefined;
	return (
		isPlainObject(lane) && lane.mode === "fresh" && lane.base === undefined
	);
}

/** Whether a node of `ir` cuts a fresh lane at the target's base or seed: the lanes an encore starts elsewhere. */
export const cutsFresh = ({ nodes }: Ir) => nodes.some(cutsAtTarget);

/**
 * The names of `kept`, finished instances of `concert` with the graph `ir`, whose fresh lane was cut from other files
 * than the target's base or seed has now. None in an encore with a `start`.
 */
export async function outdatedLanes(
	setup: HostSetup,
	{
		ir,
		concert,
		kept,
		start,
	}: {
		ir: Ir;
		concert: string;
		kept: readonly { node: string; expansion: string }[];
		start: unknown;
	},
): Promise<string[]> {
	if (start !== undefined) return [];
	const { nodes, instanceName } = indexGraph(ir);
	const names = kept
		.filter((i) => cutsAtTarget(nodes.get(i.node)))
		.map(instanceName);
	const repo = repoSetup(setup);
	if (names.length === 0) return [];
	const { lanes } = openTarget(repo.store, requireTarget(repo).repo);
	const at = (name: string) => `${concert}.${name}`;
	const outdated = await lanes.outdated(
		names.map(at),
		seedOf(repo) ?? baseOf(repo),
	);
	return names.filter((name) => outdated.includes(at(name)));
}

/** The commit such a lane starts at, or `undefined` for a base that names none. */
export async function targetCommit(
	setup: HostSetup,
): Promise<string | undefined> {
	const repo = repoSetup(setup);
	const target = requireTarget(repo);
	const seed = seedOf(repo);
	return seed
		? openTarget(repo.store, target.repo).lanes.seed(seed)
		: ((await revisionOf(target.repo, baseOf(repo))) ?? undefined);
}

/**
 * Where an encore starts: the work of the lane version `version`, on the target's base or seed as it is now, or on the
 * base it was made on when `moved` is false. Touches no lane.
 */
export function carriedStart(
	setup: HostSetup,
	version: string,
	moved: boolean,
): Promise<Carried | Clash> {
	const repo = repoSetup(setup);
	const { lanes } = openTarget(repo.store, requireTarget(repo).repo);
	const onto = moved ? (seedOf(repo) ?? baseOf(repo)) : undefined;
	return lanes.carry(version, onto);
}
