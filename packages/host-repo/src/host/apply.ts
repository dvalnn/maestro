import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
	HostContext,
	HostInstance,
	HostNodeResult,
	NodeKind,
} from "@maestro/core/host";
import type { Inputs } from "@maestro/core/node";
import { CORE_TYPES, MAESTRO_TYPE, type Ports } from "@maestro/ir";
import type { Changeset } from "../lane/index";
import {
	APPLY_CONFIG,
	APPLY_KIND,
	type ApplyConfig,
	applyConfig,
	CHANGESET_CONFIG,
	CHANGESET_KIND,
	CHANGESET_PORT,
	COMMITS_CONFIG,
	COMMITS_KIND,
	commitsConfig,
	LANE_PORT,
	repoSetup,
	requireTarget,
	setupIn,
} from "./config";
import { artifactInput, textInput } from "./inputs";
import {
	baseOf,
	LANE_SCHEMA,
	lanePorts,
	laneVersion,
	versionAt,
	withLane,
} from "./lane-input";
import { type Live, liveInstances } from "./live";
import { openTarget } from "./store";

export const BASE_FILE = "base";
const PATCH_EXT = ".patch";
const PATCH_DIGITS = 4;
const DIGITS = /^\d+$/;

export const MESSAGE_FILE = "message";
const MESSAGE_PORT = "message";
const SINCE_PORT = "since";

const CHANGESET_DIR = "changeset";

/** The patches are `0001.patch`, `0002.patch` and on, which `git am` applies in name order. */
export function writeChangeset(
	dir: string,
	changeset: Changeset,
	message: string | undefined,
): string {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, BASE_FILE), `${changeset.base}\n`);
	if (message !== undefined) writeFileSync(join(dir, MESSAGE_FILE), message);
	for (const [i, patch] of changeset.patches.entries())
		writeFileSync(
			join(dir, `${String(i + 1).padStart(PATCH_DIGITS, "0")}${PATCH_EXT}`),
			patch,
		);
	return dir;
}

function patchIndex(f: string): number | undefined {
	const digits = f.endsWith(PATCH_EXT) ? f.slice(0, -PATCH_EXT.length) : "";
	return DIGITS.test(digits) ? Number(digits) : undefined;
}

export const patchFiles = (dir: string): string[] =>
	readdirSync(dir)
		.flatMap((f) => {
			const index = patchIndex(f);
			return index === undefined ? [] : [{ f, index }];
		})
		.sort((a, b) => a.index - b.index)
		.map(({ f }) => f);

function readChangeset(dir: string): Changeset {
	let base: string;
	try {
		base = readFileSync(join(dir, BASE_FILE), "utf8").trim();
	} catch {
		throw new Error(
			`input '${CHANGESET_PORT}' is not a changeset: it has no '${BASE_FILE}' file. Wire it from a '${CHANGESET_KIND}' node's '${CHANGESET_PORT}' output`,
		);
	}
	const patches = patchFiles(dir).map((f) =>
		readFileSync(join(dir, f), "utf8"),
	);
	return { base, patches };
}

async function executeChangeset(
	inputs: Inputs,
	context: HostContext,
): Promise<HostNodeResult> {
	const setup = repoSetup(context.setup);
	const store = openTarget(setup.store, requireTarget(setup).repo);
	const changeset = await store.lanes.changeset(
		laneVersion(inputs[LANE_PORT]),
		inputs[SINCE_PORT] === undefined
			? undefined
			: laneVersion(inputs[SINCE_PORT]),
	);
	const message =
		inputs[MESSAGE_PORT] === undefined
			? undefined
			: textInput(inputs, MESSAGE_PORT);
	return {
		outcome: "ok",
		outputs: {
			[CHANGESET_PORT]: writeChangeset(
				join(context.scratch, CHANGESET_DIR),
				changeset,
				message,
			),
		},
	};
}

export function changesetKind(): NodeKind {
	return {
		name: CHANGESET_KIND,
		config: CHANGESET_CONFIG,
		resultBy: { basis: "checked", plumbing: true },
		ports: (node) => ({
			in: {
				...lanePorts({ mode: "read" }).in,
				...(Object.hasOwn(node.in ?? {}, MESSAGE_PORT)
					? { [MESSAGE_PORT]: { type: "string" } }
					: {}),
				...(Object.hasOwn(node.in ?? {}, SINCE_PORT)
					? { [SINCE_PORT]: LANE_SCHEMA }
					: {}),
			},
			out: { [CHANGESET_PORT]: { [MAESTRO_TYPE]: CORE_TYPES.dir } },
		}),
		execute: (_, inputs, context) => executeChangeset(inputs, context),
		cancel: async () => {},
	};
}

async function executeCommits(
	instance: HostInstance,
	context: HostContext,
): Promise<HostNodeResult> {
	const setup = repoSetup(context.setup);
	const store = openTarget(setup.store, requireTarget(setup).repo);
	const at = versionAt(context.concert, instance);
	await store.lanes.commits(
		commitsConfig(instance.node.config).revs,
		baseOf(setup),
		at,
	);
	return { outcome: "ok", outputs: { [LANE_PORT]: at } };
}

export function commitsKind(): NodeKind {
	return {
		name: COMMITS_KIND,
		config: COMMITS_CONFIG,
		resultBy: { basis: "checked", plumbing: true },
		ports: () => lanePorts({ mode: "fresh" }),
		execute: (instance, _, context) => executeCommits(instance, context),
		cancel: async () => {},
	};
}

const conflictReason = (files: string[], strategy?: string) => {
	const named = files.map((f) => `'${f}'`).join(", ");
	return strategy === "clean"
		? `changeset does not apply cleanly to ${named}. Use strategy 3way to merge it into a version an agent can resolve`
		: `changeset conflicts in ${named}. Extend the lane output in an agent that resolves them`;
};

async function executeApply(
	instance: HostInstance,
	inputs: Inputs,
	context: HostContext,
	live: Live,
): Promise<HostNodeResult> {
	const setup = setupIn(context);
	const config = applyConfig(instance.node.config);
	const target = requireTarget(setup);
	const store = openTarget(setup.store, target.repo, target.sparse);
	const changeset = readChangeset(
		artifactInput(inputs, context, CHANGESET_PORT),
	);
	const run = { concert: context.concert, instance, live, emit: context.emit };
	return withLane(
		store,
		setup,
		config.lane,
		inputs[LANE_PORT],
		run,
		async ({ lane }) => {
			const conflicts = await lane.apply(changeset, config.strategy);
			const outputs = { [LANE_PORT]: await lane.seal() };
			if (!conflicts.length) return { outcome: "ok", outputs };
			return {
				outcome: "rejected",
				reason: conflictReason(conflicts, config.strategy),
				outputs,
			};
		},
	);
}

const applyPorts = (config: ApplyConfig): { in: Ports; out: Ports } => {
	const lane = lanePorts(config.lane);
	return {
		in: { ...lane.in, [CHANGESET_PORT]: { [MAESTRO_TYPE]: CORE_TYPES.dir } },
		out: lane.out,
	};
};

/** The `repo.apply` kind: a changeset applied to a lane, which a conflict leaves for an agent to extend. */
export function applyKind(): NodeKind {
	const live = liveInstances();
	return {
		name: APPLY_KIND,
		config: APPLY_CONFIG,
		resultBy: { basis: "checked", plumbing: true },
		ports: (node) => applyPorts(applyConfig(node.config)),
		execute: (instance, inputs, context) =>
			live.execute(instance, (state) =>
				executeApply(instance, inputs, context, state),
			),
		cancel: (instance) => live.cancel(instance),
	};
}
