import type { ArtifactRef } from "./artifact-ref";

export type Context = {
	concert: string;
	/** Milliseconds since the Unix epoch, fixed when the instance starts. A node reads time only from here. */
	clock: number;
	/** The absolute path of an artifact in the concert's artifact area. */
	path(ref: ArtifactRef): string;
	/**
	 * The absolute path of the instance's own scratch directory. Core deletes it once it has moved the outputs, and a code
	 * instance that settles `failed` keeps it.
	 */
	scratch: string;
};

export type Facts = Readonly<Record<string, unknown>>;

export const TS_RUNTIME = "ts";

export type CodeContext = Context & {
	env: Readonly<Record<string, Facts>>;
	/** Aborts when the instance is cancelled or times out. One signal per invocation. */
	signal: AbortSignal;
	log(line: string): void;
};

/** `outputs`, when given, are the node's full outputs, checked against its `out`, in their own field so a rejection never reads as outputs (ADR 0008). */
export type Rejection<O = Readonly<Record<string, unknown>>> = {
	outcome: "rejected";
	reason: string;
	outputs?: O;
};

export const reject = <O = never>(
	reason: string,
	outputs?: O,
): Rejection<O> => ({
	outcome: "rejected",
	reason,
	...(outputs !== undefined && { outputs }),
});
