import type { JsonSchema } from "./types";

/** Best to worst, the one order every aggregation of outcomes follows (ADR 0006). */
export const OUTCOMES = ["ok", "skipped", "rejected", "failed"] as const;

export type Outcome = (typeof OUTCOMES)[number];

/**
 * Why an instance skipped (ADR 0023): an unavailable input, its own `when` guard, a sibling that ended its group, or a
 * group with no items. A new cause needs an ADR.
 */
export const SKIP_CAUSES = [
	"upstream",
	"guard",
	"cancelled",
	"no-items",
] as const;

export type SkipCause = (typeof SKIP_CAUSES)[number];

/** A skipped one carries a `cause` from IR 1.5 on, and none before (ADR 0023). */
export type Settled<T> =
	| { outcome: "ok"; value: T }
	| { outcome: "rejected" | "failed"; value?: T; reason: string }
	| { outcome: "skipped"; value?: T; reason?: string; cause?: SkipCause };

/** The worst of `outcomes`: `failed` > `rejected` > `skipped` > `ok`. An empty input is `ok` (ADR 0006). */
export function worstOutcome(outcomes: Iterable<Outcome>): Outcome {
	let worst: Outcome = "ok";
	for (const outcome of outcomes)
		if (OUTCOMES.indexOf(outcome) > OUTCOMES.indexOf(worst)) worst = outcome;
	return worst;
}

/**
 * The JSON Schema of `Settled<T>`, where `valueSchema` is T's. `valueSchema` sits at `properties.value`, the
 * subschema a `data` edge into a fan-in input is checked against (ADR 0006).
 */
export function settledSchema(
	valueSchema: JsonSchema,
): Exclude<JsonSchema, boolean> {
	return {
		type: "object",
		required: ["outcome"],
		additionalProperties: false,
		properties: {
			outcome: { enum: [...OUTCOMES] },
			value: valueSchema,
			reason: { type: "string" },
			cause: { enum: [...SKIP_CAUSES] },
		},
		// One branch per member of `Settled`. A `true` entry declares a field its branch requires, as Ajv's
		// strictRequired demands.
		oneOf: [
			{
				required: ["value"],
				properties: {
					outcome: { const: "ok" },
					value: true,
					reason: false,
					cause: false,
				},
			},
			{
				required: ["reason"],
				properties: {
					outcome: { enum: ["rejected", "failed"] },
					reason: true,
					cause: false,
				},
			},
			{ properties: { outcome: { const: "skipped" } } },
		],
	};
}
