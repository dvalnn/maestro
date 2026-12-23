import Ajv2020, {
	type ErrorObject,
	type ValidateFunction,
} from "ajv/dist/2020";
import { pointerSegments, registerMaestroType } from "./maestro-type";
import type { JsonSchema } from "./types";

export const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

export type Validator = Ajv2020;

/** The annotation beside a `pattern` that says its rule in words, as the rest of "must be …". */
export const PATTERN_RULE = "x-maestro-rule";

// The one schema validator of the process, as each instance compiles the meta-schema anew. It registers no schema by
// `$id`, so two with one `$id` do not clash. `format` is an annotation only: neither compose nor perform validates it.
let shared: Validator | undefined;

/** Built at the first call, never at import: compiling is slow, and each pack bundles a copy of this module. */
export function validator(): Validator {
	shared ??= registerMaestroType(
		new Ajv2020({
			allErrors: true,
			// An error then carries its schema, where the rule of a pattern sits.
			verbose: true,
			strictTypes: false,
			strictTuples: false,
			validateFormats: false,
			addUsedSchema: false,
			// Each validator is called a few times, so optimizing its code never pays back.
			code: { optimize: false },
		}).addKeyword({ keyword: PATTERN_RULE, schemaType: "string" }),
	);
	return shared;
}

function ruleOf({ keyword, parentSchema }: ErrorObject) {
	const rule = keyword === "pattern" && parentSchema?.[PATTERN_RULE];
	return rule ? `must be ${rule}` : undefined;
}

function refusedKey({ parentSchema }: ErrorObject) {
	const rule = parentSchema?.propertyNames?.[PATTERN_RULE];
	return `is not an allowed name${rule ? `: it must be ${rule}` : ""}`;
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
	return (
		(validate.errors ?? [])
			// An "if" error only repeats the more precise error of the branch it applies.
			.filter((e) => e.propertyName === undefined && e.keyword !== "if")
			.map((e) => {
				const segments = pointerSegments(e.instancePath);
				const { additionalProperty: extra, propertyName: key } = e.params;
				if (typeof key === "string")
					return `${subject([...segments, key])} ${refusedKey(e)}`;
				const detail = typeof extra === "string" ? ` ('${extra}')` : "";
				return `${subject(segments)} ${ruleOf(e) ?? e.message}${detail}`;
			})
	);
}
