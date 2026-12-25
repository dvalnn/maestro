import type { ArtifactRef } from "./artifact-ref";
import type { Outcome } from "./outcome";
import type { AnswerType } from "./types";

/** A node id and its expansion path (architecture 7), in ir's format (`formatExpansion`). */
export type NodeInstance = NonNullable<ArtifactRef["producer"]>;

/** Fields core stores opaquely with the instance's events and record, as JSON. */
export type Enrichment = Readonly<Record<string, unknown>>;

/** A progress event a host instance emits, as JSON. Core stores it by node id and expansion path, opaquely. */
export type HostEvent = Readonly<Record<string, unknown>>;

/**
 * What an event says about its instance (CORE-10). `reused`: a resume kept its record. `awaiting`: it holds for an
 * approval ruling (ADR 0021), still `running`. `log`: its worker wrote `line`, or its cancel hook failed.
 */
export type EventBody =
	| { type: "running" }
	| {
			type: "settled";
			outcome: Outcome;
			reason?: string;
			enrichment?: Enrichment;
	  }
	| { type: "reused" }
	| { type: "awaiting" }
	| ({
			/** An operator ruled on the approval's request, as it was shown (ADR 0029). */
			type: "ruled";
			prompt: string;
			inputs: Readonly<Record<string, unknown>>;
			answerType?: AnswerType;
	  } & (
			| { outcome: "ok"; answer?: string }
			| { outcome: "rejected"; reason: string }
	  ))
	| { type: "progress"; event: HostEvent }
	| { type: "log"; line: string };

/** `seq` orders all events of a store and is the cursor `events` reads after. `at` is epoch milliseconds. */
export type ConcertEvent = NodeInstance & {
	seq: number;
	at: number;
} & EventBody;
