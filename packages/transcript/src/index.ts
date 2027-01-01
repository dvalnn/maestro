import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

export type Section = { name: string; columns: number; shown: string };

const SUFFIX = /\.txt$/;

const block = (s: Section, show: (shown: string) => string) =>
	`## ${s.name}\n${"─".repeat(Math.max(0, s.columns - 1))}┐\n${show(s.shown)}\n`;

/**
 * Expects `sections`, without color, to be the text of the committed `file`. `TRANSCRIPTS=write` rewrites `file` first;
 * `TRANSCRIPTS_COLOR=<dir>` also leaves the colored sections there, as `.ansi`, for `picture.ts` to draw.
 */
export async function transcript(file: URL, sections: readonly Section[]) {
	const text = sections
		.map((s) => block(s, stripVTControlCharacters))
		.join("\n");
	if (process.env.TRANSCRIPTS === "write") await Bun.write(file, text);
	const colored = process.env.TRANSCRIPTS_COLOR;
	if (colored) {
		await mkdir(colored, { recursive: true });
		await Bun.write(
			join(colored, basename(fileURLToPath(file)).replace(SUFFIX, ".ansi")),
			sections.map((s) => block(s, (shown) => shown)).join("\n"),
		);
	}
	const committed = Bun.file(file);
	expect(text).toBe((await committed.exists()) ? await committed.text() : "");
}

export { fixedRun, until } from "./fixed";
export { shapeOf } from "./shape";
