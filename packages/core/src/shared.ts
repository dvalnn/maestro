import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { NodeInstance, WorkerRef } from "@maestro/ir";
import type { Host, NodeKind } from "./host";
import type { LoadCode, Outputs } from "./node";

export const sha256Hex = (data: string | Uint8Array) =>
	new Bun.CryptoHasher("sha256").update(data).digest("hex");

/** A link is an entry of its own and is never walked into, unlike a recursive `readdir`, which in Bun follows links. */
export async function walk(dir: string): Promise<Dirent[]> {
	const found = await readdir(dir, { withFileTypes: true });
	const nested = await Promise.all(
		found.map((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [])),
	);
	return [...found, ...nested.flat()];
}

export const tildeOf = (path: string, home: string | undefined) => {
	if (!home) return path;
	// Trailing slashes go first; a HOME of only slashes leaves "", the root.
	const root = home.replace(/\/+$/, "");
	if (path === home || (root ? path === root : path === "/")) return "~";
	return path.startsWith(`${root}/`) ? `~${path.slice(root.length)}` : path;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const instanceKey = ({ node, expansion }: NodeInstance) =>
	`${node}\0${expansion}`;

export const isOutputs = (value: unknown): value is Outputs =>
	isRecord(value) &&
	!Object.hasOwn(value, "outcome") &&
	!Object.hasOwn(value, "reason");

/** A loaded function as core calls it: with a code node's inputs and context, or with a `parMap` or `parFind` item. */
export type Loaded = (...args: unknown[]) => unknown;

const isFunction = (value: unknown): value is Loaded =>
	typeof value === "function";

/** @throws Error when `loadCode` fails, or what it resolves is not a function. */
export async function loadFunction(
	loadCode: LoadCode,
	ref: WorkerRef,
): Promise<Loaded> {
	const fn: unknown = await loadCode(ref);
	if (!isFunction(fn))
		throw new Error(`'${ref.export}' in '${ref.module}' is not a function`);
	return fn;
}

export type HostKind = { host: Host; kind: NodeKind };

export function kindLookup(
	hosts: readonly Host[],
): (name: string) => HostKind | undefined {
	const kinds = new Map<string, HostKind>();
	for (const host of hosts)
		for (const kind of host.kinds) {
			const other = kinds.get(kind.name)?.host.name;
			if (other !== undefined)
				throw new Error(
					`node kind '${kind.name}' is registered twice, by host '${other}' and by host '${host.name}'\nLoad only one host that registers '${kind.name}'`,
				);
			kinds.set(kind.name, { host, kind });
		}
	return (name) => kinds.get(name);
}
