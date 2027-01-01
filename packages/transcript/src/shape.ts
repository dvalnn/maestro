/** The shape of a `--json` document for a section: a sorted line per field with its type, `[]` or `{}` for an empty one. */
export function shapeOf(value: unknown, path = ""): string[] {
	const under = (key: string) => (path ? `${path}.${key}` : key);
	const lines = Array.isArray(value)
		? value.flatMap((item) => shapeOf(item, `${path}[]`))
		: value && typeof value === "object"
			? Object.entries(value).flatMap(([k, v]) => shapeOf(v, under(k)))
			: [`${path}: ${value === null ? "null" : typeof value}`];
	const empty = Array.isArray(value) ? "[]" : "{}";
	return lines.length ? [...new Set(lines)].sort() : [`${path}: ${empty}`];
}
