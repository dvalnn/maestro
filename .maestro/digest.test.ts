import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	call,
	classics,
	scratch,
	stubOutputs,
	targetRepo,
} from "./testing/stub";

test("performs the repo digest with a stub when installed classics has no digest", async () => {
	const dir = mkdtempSync(join(scratch, "digest-"));
	try {
		const pack = join(dir, "classics");
		cpSync(await classics, pack, { recursive: true, verbatimSymlinks: true });
		// Each entry but the digest, since the repo's config sets keys of the others.
		const entry = join(pack, "index.js");
		const { describe } = await import(entry);
		const described = describe().filter(
			(c: { name: string }) => c.name !== "digest",
		);
		writeFileSync(
			entry,
			`export const describe = () => ${JSON.stringify(described)}; export const build = () => null;\n`,
		);
		const day = join(dir, "day.json");
		writeFileSync(
			day,
			JSON.stringify({
				project: "Pocket Observatory",
				date: "2027-01-02",
				asOf: "2027-01-03T08:17:00+05:30",
				items: [
					{
						id: "catalogues",
						kind: "decided",
						at: "2027-01-02T18:43:00+05:30",
						about: [],
						sources: [
							{ label: "Keeper's log", url: "https://example.org/log" },
						],
						title: "Catalogues stay on site",
					},
				],
			}),
		);
		const data = join(dir, "data");
		const ran = await call(
			[
				"perform",
				".maestro/digest.ts",
				"--preset",
				"stub",
				"--day",
				day,
				"--json",
				"-c",
				`packs=[${pack}]`,
				"-c",
				`target.repo=${targetRepo()}`,
				"-c",
				'target.prepare="true"',
			],
			data,
			{
				MAESTRO_STUB_OUTPUTS: stubOutputs({
					"agent/words.json": { topics: [] },
				}),
			},
		);
		expect(ran).toMatchObject({ code: 0 });
		const result: unknown = JSON.parse(ran.out);
		expect(result).toMatchObject({
			status: "ok",
			outputs: { page: [expect.anything()] },
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
