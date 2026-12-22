import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import { pointerSegments, registerMaestroType } from "./maestro-type";
import type { JsonSchema } from "./types";

export const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

export type Validator = Ajv2020;

// The one schema validator of the process, as each instance compiles the meta-schema anew. It registers no schema by
// `$id`, so two with one `$id` do not clash. `format` is an annotation only: neither compose nor perform validates it.
let shared: Validator | undefined;

/** Built at the first call, never at import: compiling is slow, and each pack bundles a copy of this module. */
export function validator(): Validator {
	shared ??= registerMaestroType(
		new Ajv2020({
			allErrors: true,
			strictTypes: false,
			strictTuples: false,
			validateFormats: false,
			addUsedSchema: false,
			// Each validator is called a few times, so optimizing its code never pays back.
			code: { optimize: false },
		}),
	);
	return shared;
}

/** A key off its `propertyNames` is named by its own path, once. */
export function violations(
	ajv: Validator,
	schema: JsonSchema,
	data: unknown,
	subject: (segments: string[]) => string,
): string[] {
	let validate: ValidateFunction;
	try {
		validate = ajv.compile(schema);
	} catch (error) {
		return [
			`${subject([])} has a schema that does not compile: ${messageOf(error)}`,
		];
	}
	if (validate(data)) return [];
	return (validate.errors ?? [])
		.filter((e) => e.propertyName === undefined)
		.map((e) => {
			const segments = pointerSegments(e.instancePath);
			const { additionalProperty: extra, propertyName: key } = e.params;
			if (typeof key === "string")
				return `${subject([...segments, key])} is not an allowed name`;
			const detail = typeof extra === "string" ? ` ('${extra}')` : "";
			return `${subject(segments)} ${e.message}${detail}`;
		});
}
