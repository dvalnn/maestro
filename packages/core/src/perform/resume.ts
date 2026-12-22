import {
	ARTIFACT_TYPES,
	canonicalJson,
	findMarked,
	type GroupNode,
	type IrNode,
} from "@maestro/ir";
import type { Inputs, Outputs } from "../node";
import { instanceKey, isRecord, sha256Hex } from "../shared";
import type { InstanceRecord } from "./record";

export type Kept = { key: string; outputs: Outputs };

export function keptOf(
	instances: readonly InstanceRecord[],
): Map<string, Kept> {
	const kept = new Map<string, Kept>();
	for (const i of instances)
		if (i.status === "ok" && i.key !== undefined && i.outputs !== undefined)
			kept.set(instanceKey(i), { key: i.key, outputs: i.outputs });
	return kept;
}

export type Leaf = Exclude<IrNode, GroupNode>;

/** Each input artifact stands for its content hash, and object keys are in order (architecture 7). */
export function resumeKey(node: Leaf, inputs: Inputs): string {
	const hashes = new Map<unknown, unknown>();
	for (const [port, schema] of Object.entries(node.in ?? {}))
		for (const { type, value } of findMarked(schema, inputs[port]))
			if (ARTIFACT_TYPES.has(type) && isRecord(value))
				hashes.set(value, value.contentHash);
	const text = canonicalJson({ node, inputs }, (value) =>
		hashes.has(value) ? hashes.get(value) : value,
	);
	return sha256Hex(text);
}
