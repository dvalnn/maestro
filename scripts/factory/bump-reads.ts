// One file per notes read whose answer is not on its PR yet, since the PR can move to another release meanwhile.
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isJson } from "../../.maestro/json";
import { HARNESSES, type HarnessName } from "../record-fixtures";

/** What a notes read is of: a release, and the number of the PR that brings it. */
export type Subject = { harness: HarnessName; version: string; pull: number };

/** Kept from before the start, so a tick cut short leaves a read whose concert its `tour` still finds. */
export type Read = Subject & {
	/** The concert starts on this tour, which no other read has. The owner may take it off. */
	tour: string;
	/** The id maestro gave it, absent until a tick knows it. */
	concert?: string;
};

/** Differs for each subject. */
export const keyOf = ({ harness, version, pull }: Subject) =>
	`${pull}-${harness}-${version}`;

function parsed(text: string): Read | undefined {
	const doc: unknown = JSON.parse(text);
	if (!isJson(doc)) return undefined;
	const { tour, concert, version, pull } = doc;
	const harness = HARNESSES.find((h) => h === doc.harness);
	return harness &&
		typeof tour === "string" &&
		(concert === undefined || typeof concert === "string") &&
		typeof version === "string" &&
		typeof pull === "number"
		? { harness, version, pull, tour, concert }
		: undefined;
}

/** `cache` is the factory's own cache folder. */
export function readsOf(cache: string) {
	const dir = join(cache, "bump-notes");
	const fileOf = (subject: Subject) => join(dir, `${keyOf(subject)}.json`);
	return {
		has: (subject: Subject) => existsSync(fileOf(subject)),
		list: () =>
			existsSync(dir)
				? readdirSync(dir)
						.filter((name) => name.endsWith(".json"))
						.map((name) => join(dir, name))
				: [],
		at(file: string): Read {
			const read = parsed(readFileSync(file, "utf8"));
			if (read) return read;
			throw new Error(
				"it holds no notes read\nRemove it to read the notes anew",
			);
		},
		keep(read: Read) {
			mkdirSync(dir, { recursive: true });
			const file = fileOf(read);
			writeFileSync(`${file}.new`, JSON.stringify(read));
			renameSync(`${file}.new`, file);
		},
		drop: (subject: Subject) => rmSync(fileOf(subject)),
	};
}
