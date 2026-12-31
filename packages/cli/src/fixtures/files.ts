import { readFileSync } from "node:fs";
import {
	type ArtifactRef,
	type CodeContext,
	code,
	composition,
	File,
	iter,
	List,
	Text,
} from "@maestro/sdk";

export function read({ doc }: { doc: ArtifactRef }, ctx: CodeContext) {
	return { text: readFileSync(ctx.path(doc), "utf8") };
}

export const files = composition(
	"files",
	{ params: { docs: List(File()) }, examples: [{}] },
	({ docs }) =>
		iter.parMap(
			docs,
			(doc) => code(read, { in: { doc }, out: { text: Text() } }),
			{ label: "fan", onError: "stop" },
		),
);
