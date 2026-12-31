import { afterAll, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { pack } from "./pack";

// Inside the checkout, so the bundler resolves the SDK the glue imports.
const root = mkdtempSync(join(import.meta.dir, ".pack-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("the profiles a pack ships keep the text of each link", async () => {
	const dir = join(root, "linked");
	const write = (path: string, text: string) =>
		Bun.write(join(dir, path), text);
	await Promise.all([
		write("src/index.ts", "export {};\n"),
		write("README.md", "# linked\n"),
		write("package.json", '{ "version": "0.1.0" }\n'),
		write("profiles/kit/profile.yaml", "harnessExtras: extras\n"),
		write("profiles/kit/extras/models.json", "{}\n"),
	]);
	mkdirSync(join(dir, "profiles/kit/extras/lib"));
	symlinkSync(
		"../models.json",
		join(dir, "profiles/kit/extras/lib/models.json"),
	);

	const out = await pack(dir, join(root, "dist"));

	expect(readlinkSync(join(out, "profiles/kit/extras/lib/models.json"))).toBe(
		"../models.json",
	);
});

test("the pack build names each file left outside its bundle and writes nothing", async () => {
	const dir = join(root, "print");
	const out = join(root, "print-out");
	const write = (path: string, text: string) =>
		Bun.write(join(dir, path), text);
	await Promise.all([
		write(
			"src/index.ts",
			`import caption from "./assets/caption.txt" with { type: "file" };
import captionText from "./assets/caption.txt" with { type: "text" };
import credits from "./assets/credits.txt" with { type: "file" };
export const copy = { caption, captionText, credits };`,
		),
		write("src/assets/caption.txt", "Caption"),
		write("src/assets/credits.txt", "Credits"),
		write("README.md", "# Print\n"),
		write("package.json", '{ "version": "0.1.0" }\n'),
	]);
	mkdirSync(out);
	const built = Bun.spawnSync([
		process.execPath,
		join(import.meta.dir, "pack.ts"),
		dir,
		out,
	]);

	expect(built.exitCode).toBe(1);
	expect(readdirSync(out)).toEqual([]);
	const error = built.stderr.toString();
	expect(error).toContain("assets/caption.txt");
	expect(error).toContain("assets/credits.txt");
	expect(error).not.toContain("with { type: 'file' }");
	expect(error).toMatch(/\btype:\s*(["'])text\1/);
});
