import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	classics,
	maestro,
	scratch,
	stubOutputs,
	targetRepo,
} from "./testing/stub";

const heading = (version: string) =>
	`### [\`v${version}\`](https://github.com/x/pi/releases/tag/v${version})\n\n[Compare Source](https://github.com/x/pi/compare/v1...v${version})\n`;

const NOTES = [
	"### Release Notes",
	"<details>\n<summary>x/pi (pi)</summary>",
	`${heading("1.12.0")}\n### Added\n\n- A quiet mode.`,
	`${heading("1.11.2")}\n- A fix that stops in the mid`,
	heading("1.11.1"),
	"</details>\n\n---",
].join("\n\n");

test("a read names each release with no notes, beside those its reader found cut off, and no other", async () => {
	const dir = mkdtempSync(join(scratch, "notes-"));
	const notes = join(dir, "notes.md");
	writeFileSync(notes, NOTES);
	const answer = {
		owner: ["1.12.0 drops a flag"],
		adopt: ["1.12.0 adds a quiet mode"],
		unread: ["1.11.2", "9.9.9"],
	};
	const performed = await maestro(
		[
			"perform",
			".maestro/bump-notes.ts",
			"--preset",
			"stub",
			"--harness",
			"pi",
			"--releases",
			"1.11.0,1.11.1,1.11.2,1.12.0",
			"--notes",
			notes,
			"--json",
			"-c",
			`packs=[${await classics}]`,
			"-c",
			`target.repo=${targetRepo()}`,
			"-c",
			'target.prepare="true"',
		],
		join(dir, "data"),
		{
			MAESTRO_STUB_OUTPUTS: stubOutputs({ "reader/read.json": answer }),
		},
	);
	const concert = JSON.parse(performed);
	expect(concert.status).toBe("ok");
	expect(concert.outputs.read).toEqual({
		...answer,
		unread: ["1.11.0", "1.11.1", "1.11.2"],
	});
});
