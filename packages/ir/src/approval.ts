import { firstDuplicate } from "./expansion";
import { ARTIFACT_TYPES, schemaMarkers } from "./maestro-type";
import type { JsonSchema } from "./types";
import { readsFrom } from "./version";

const PLACEHOLDERS_MINOR = 7;
// The braces hold a port name, as `portName` in ir.schema.json writes it.
const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** The input names an approval's prompt shows, each `{name}` in order. */
export const placeholdersOf = (prompt: string): string[] =>
	[...prompt.matchAll(PLACEHOLDER)].flatMap(([, name]) => name ?? []);

/** Whether an approval of this IR version shows input values in its prompt: before 1.7 braces stay as written. */
export const showsInputs = (irVersion: string, prompt: string) =>
	readsFrom(irVersion, PLACEHOLDERS_MINOR) && placeholdersOf(prompt).length > 0;

const shown = (value: unknown) =>
	typeof value === "string" ? value : JSON.stringify(value);

/** One pass, so a filled value is never filled again. */
export const fillPrompt = (
	prompt: string,
	inputs: Readonly<Record<string, unknown>>,
) => prompt.replace(PLACEHOLDER, (_, name: string) => shown(inputs[name]));

export const holdsArtifact = (schema: JsonSchema) =>
	schemaMarkers(schema).some((m) => ARTIFACT_TYPES.has(m.type));

const isTypable = (option: string) =>
	option !== "" && option.trim() === option && !/\p{Cc}/u.test(option);

/** `problem` is a predicate of the list, such as `is empty`. */
export function parseOptions(
	value: unknown,
): { options: string[] } | { problem: string } {
	if (!Array.isArray(value) || !value.every((o) => typeof o === "string"))
		return { problem: "is not a list of texts" };
	if (value.length === 0) return { problem: "is empty" };
	const untypable = value.find((o) => !isTypable(o));
	if (untypable !== undefined)
		return {
			problem: `holds ${JSON.stringify(untypable)}, which an operator cannot type`,
		};
	const repeated = firstDuplicate(value);
	if (repeated !== undefined)
		return { problem: `repeats ${JSON.stringify(repeated.key)}` };
	return { options: value };
}
