import { resolve } from "node:path";
import {
	ARTIFACT_TYPES,
	isPlainObject,
	type JsonSchema,
	MAESTRO_TYPE,
} from "@maestro/ir";
import type { Described } from "@maestro/sdk/loader";
import type { Options, Values } from "./command";
import { paint, table, usageError, wrapping } from "./output";
import { flagFor, flagName, flagOf } from "./params";

type ParamFlags = {
	options: Options;
	/** Param name by flag name, without the dashes. */
	params: ReadonlyMap<string, string>;
};

const NEGATION = "no-";

const isFile = (schema: JsonSchema) =>
	isPlainObject(schema) && ARTIFACT_TYPES.has(String(schema[MAESTRO_TYPE]));

// An artifact schema's `type` describes the file's content, not the path its flag takes.
const typeOf = (schema: JsonSchema) =>
	isPlainObject(schema) && !isFile(schema) ? schema.type : undefined;

const itemsOf = (schema: JsonSchema): JsonSchema =>
	isPlainObject(schema) && isPlainObject(schema.items) ? schema.items : true;

const takes = (taken: Options, key: string) =>
	Object.hasOwn(taken, key) ||
	(key.startsWith(NEGATION) &&
		taken[key.slice(NEGATION.length)]?.type === "boolean");

export function paramFlags(
	composition: Described,
	taken: Options,
	label: string,
): ParamFlags {
	const options: Record<string, Options[string]> = {};
	const params = new Map<string, string>();
	for (const [name, schema] of Object.entries(composition.params.properties)) {
		const key = flagName(name);
		const flag = flagFor(key);
		const other = params.get(key);
		if (other !== undefined)
			throw usageError(
				`params '${other}' and '${name}' of '${label}' both take ${flag}`,
				`Rename one of them in the composition`,
			);
		if (takes(taken, key))
			throw usageError(
				`param '${name}' of '${label}' takes ${flag}, which the command takes too`,
				`Rename '${name}' in the composition`,
			);
		const description =
			isPlainObject(schema) && typeof schema.description === "string"
				? schema.description
				: `Param ${name}`;
		options[key] = {
			type: typeOf(schema) === "boolean" ? "boolean" : "string",
			multiple: typeOf(schema) === "array",
			arg: "value",
			desc: description,
		};
		params.set(key, name);
	}
	return { options, params };
}

function numberOf(flag: string, value: string): number {
	const number = Number(value);
	if (value.trim() === "" || !Number.isFinite(number))
		throw usageError(
			`${flag} takes a number, not '${value}'`,
			`Pass ${flag} a number`,
		);
	return number;
}

function read(
	flag: string,
	schema: JsonSchema,
	value: string | boolean,
	cwd: string,
) {
	if (typeof value === "boolean") return value;
	if (isFile(schema)) return resolve(cwd, value);
	if (isPlainObject(schema) && Object.hasOwn(schema, MAESTRO_TYPE))
		return value;
	const type = typeOf(schema);
	if (type === "string") return value;
	if (type === "integer" || type === "number") return numberOf(flag, value);
	try {
		return JSON.parse(value);
	} catch {
		throw usageError(
			`${flag} takes JSON, not '${value}'`,
			`Pass ${flag} a JSON value, such as '{"key": 1}'`,
		);
	}
}

export function flagValues(
	composition: Described,
	{ params }: ParamFlags,
	values: Values,
	cwd: string,
): Record<string, unknown> {
	const given: Record<string, unknown> = {};
	for (const [key, name] of params) {
		const value = values[key];
		if (value === undefined) continue;
		const schema = composition.params.properties[name] ?? true;
		const flag = flagFor(key);
		given[name] = Array.isArray(value)
			? value.map((v) => read(flag, itemsOf(schema), v, cwd))
			: read(flag, schema, value, cwd);
	}
	return given;
}

export type ParamEntry = {
	name: string;
	flag: string;
	/** `text`, `integer`, `number`, `bool`, `list`, `json`, or the `x-maestro-type` the param takes. */
	type: string;
	required: boolean;
	default?: unknown;
	description?: string;
};

const TYPE_LABELS: Readonly<Record<string, string>> = {
	string: "text",
	integer: "integer",
	number: "number",
	boolean: "bool",
	array: "list",
};
const JSON_LABEL = "json";

function typeLabel(schema: JsonSchema): string {
	if (!isPlainObject(schema)) return JSON_LABEL;
	const marked = schema[MAESTRO_TYPE];
	if (typeof marked === "string") return marked;
	return TYPE_LABELS[String(schema.type)] ?? JSON_LABEL;
}

export function paramEntries(composition: Described): ParamEntry[] {
	const { properties, required } = composition.params;
	return Object.entries(properties).map(([name, schema]) => {
		const hints = isPlainObject(schema) ? schema : {};
		return {
			name,
			flag: flagOf(name),
			type: typeLabel(schema),
			required: required.includes(name),
			...(hints.default !== undefined && { default: hints.default }),
			...(typeof hints.description === "string" && {
				description: hints.description,
			}),
		};
	});
}

export const flagUsage = (p: ParamEntry) =>
	p.type === TYPE_LABELS.boolean ? p.flag : `${p.flag} <${p.type}>`;

function shownItem(value: unknown): string {
	return typeof value === "string" && value !== ""
		? value
		: JSON.stringify(value);
}

function shownDefault(p: ParamEntry, value: unknown, color: boolean): string {
	if (p.type !== TYPE_LABELS.array || !Array.isArray(value))
		return shownItem(value);
	const flag = paint("cyan", p.flag, color);
	return value.map((v) => `${flag} ${shownItem(v)}`).join(" ");
}

function fallback(p: ParamEntry, color: boolean): string {
	if (p.required) return "required";
	return p.default === undefined
		? "optional"
		: shownDefault(p, p.default, color);
}

export function paramsBlock(
	composition: Described,
	color = false,
	columns = 0,
): string | undefined {
	const params = paramEntries(composition);
	if (!params.length) return undefined;
	const rows = params.map((p) => [
		`  ${paint("cyan", flagUsage(p), color)}`,
		fallback(p, color),
		p.description ?? "",
	]);
	return `${paint("bold", "Params", color)}\n${table(rows, false, wrapping(columns))}`;
}
