import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

type Reported = { line: number; category: string; text: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function lineOf(entry: Record<string, unknown>): number {
	if (!isRecord(entry.location) || !isRecord(entry.location.start)) return -1;
	const { line } = entry.location.start;
	return typeof line === "number" ? line : -1;
}

function toReported(entry: unknown): Reported {
	if (!isRecord(entry)) throw new Error("unexpected diagnostic entry");
	return {
		line: lineOf(entry),
		category: typeof entry.category === "string" ? entry.category : "",
		text: typeof entry.message === "string" ? entry.message : "",
	};
}

function parseReported(stdout: string): Reported[] {
	const parsed: unknown = JSON.parse(stdout);
	if (!isRecord(parsed) || !Array.isArray(parsed.diagnostics))
		throw new Error(`unexpected biome json output: ${stdout}`);
	return parsed.diagnostics.map(toReported);
}

async function biomeCheck(source: string) {
	const dir = mkdtempSync(join(tmpdir(), "diagnostic-wording-"));
	dirs.push(dir);
	const file = join(dir, "sample.test.ts");
	writeFileSync(file, source);
	const child = Bun.spawn(
		[
			"bunx",
			"biome",
			"check",
			"--config-path",
			ROOT,
			"--formatter-enabled=false",
			"--error-on-warnings",
			"--reporter=json",
			file,
		],
		{ cwd: ROOT, stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { exitCode, stderr, reported: parseReported(stdout) };
}

test("reports array-bodied arrows reading message or hint inside expect(...) with expect.stringContaining guidance, and ignores bare expressions, objects and filter predicates", async () => {
	const sample = [
		'import { expect } from "bun:test";',
		"",
		"declare const diagnostics: { code: string; severity: string; message: string; hint: string }[];",
		"",
		"expect(diagnostics.map((d) => [d.code, d.message])).toEqual([]);",
		"expect(diagnostics.map((d) => [d.code, d.hint])).toEqual([]);",
		"export const outside = diagnostics.map((d) => [d.code, d.message]);",
		"expect(diagnostics.map((d) => d.message)).toEqual([]);",
		"expect(diagnostics.map((d) => d.hint)).toEqual([]);",
		"expect(diagnostics.map((d) => ({ code: d.code, message: d.message }))).toEqual([]);",
		'expect(diagnostics.filter((d) => d.severity !== "error" || d.hint === "")).toEqual([]);',
		'expect(diagnostics.filter((d) => d.message === "x")).toEqual([]);',
		"",
	].join("\n");

	const { exitCode, reported } = await biomeCheck(sample);
	const guidance = /^(?=.*\bcode\b)(?=.*expect\.stringContaining)/;

	expect(exitCode).not.toBe(0);
	expect(reported).toEqual([
		{
			line: 5,
			category: "plugin",
			text: expect.stringMatching(guidance),
		},
		{
			line: 6,
			category: "plugin",
			text: expect.stringMatching(guidance),
		},
	]);
});
