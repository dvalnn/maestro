// A spec written in an issue body, in the shape of the spec comment (docs/agents/factory.md, Rules, Build: Spec ticket).

import { classify } from "../../.maestro/triage/risk";
import { readSpec } from "../../.maestro/triage/spec-body";
import { parseTriage, type Triage } from "./route";
import { message } from "./tick";

/**
 * The spec in issue `body` as the triage result a routed triage leaves, or each fault that keeps it from being one:
 * a missing, repeated or placeholder part, a requirement off the EARS shape, a path outside the repo, a part the triage
 * schema refuses.
 */
export function specOfBody(
	body: string,
): { result: Triage } | { faults: string[] } {
	const { spec, faults } = readSpec(body);
	if (faults.length) return { faults };
	const result = {
		verdict: "ready-for-agent",
		questions: [],
		spec,
		...classify(spec.touches, ""),
	};
	try {
		return { result: parseTriage(result) };
	} catch (error) {
		return { faults: [`The spec breaks its schema: ${message(error)}.`] };
	}
}
