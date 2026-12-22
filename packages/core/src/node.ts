import type { CodeContext, Rejection, WorkerRef } from "@maestro/ir";

/** An artifact arrives as its `ArtifactRef` (ADR 0007). */
export type Inputs = Readonly<Record<string, unknown>>;

/**
 * Output values by port name, as JSON. Where an artifact marker reaches, a value is the absolute path of a file or
 * directory the node wrote, which core moves into the artifact area (ADR 0007), or an `ArtifactRef`.
 */
export type Outputs = Readonly<Record<string, unknown>> & {
	readonly outcome?: never;
	readonly reason?: never;
};

/** The function a code node names, erased to its one shape (ADR 0008). A throw settles the instance `failed`. */
export type CodeEntry = (
	inputs: Inputs,
	context: CodeContext,
) => Outputs | Rejection | Promise<Outputs | Rejection>;

export type KeyFunction = (item: unknown) => unknown;

export type LoadCode = (ref: WorkerRef) => Promise<CodeEntry | KeyFunction>;

export type NodeResult =
	| { outcome: "ok"; outputs: Outputs }
	| { outcome: "rejected" | "failed"; reason: string; outputs?: Outputs };
