// A spec written in an issue body, in the shape of the spec comment (factory.md, Rules, Build: Spec ticket).

import { classify } from "../../.maestro/triage/risk";
import { readSpec } from "../../.maestro/triage/spec-body";
import { parseTriage, type Triage } from "./route";
import { message } from "./text";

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
