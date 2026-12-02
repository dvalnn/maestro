// Counts the sites a Biome grit plugin flags: bun scripts/lint-sites.ts <rule.grit> [base rev]
import {
	cpSync,
	mkdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { unpackBase } from "./base-tree";

export type Diagnostic = {
	category?: string;
	message?: string;
	path?: string;
	line?: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

function diagnosticOf(entry: unknown): Diagnostic[] {
	if (!isRecord(entry)) return [];
	const { category, message, location } = entry;
	const at = isRecord(location) ? location : {};
	const start = isRecord(at.start) ? at.start : {};
	return [
		{
			category: typeof category === "string" ? category : undefined,
			message: typeof message === "string" ? message : undefined,
			path: typeof at.path === "string" ? at.path : undefined,
			line: typeof start.line === "number" ? start.line : undefined,
		},
	];
}

/** The diagnostics in Biome's `--reporter=json` output, past any notice printed before the JSON. */
export function diagnosticsOf(json: string): Diagnostic[] {
	// Biome prints a notice before the JSON.
	const start = json.indexOf('{"summary"');
	const parsed: unknown = JSON.parse(start < 0 ? json : json.slice(start));
	const list = isRecord(parsed) ? parsed.diagnostics : undefined;
	return Array.isArray(list) ? list.flatMap(diagnosticOf) : [];
}

/** The messages a rule's `register_diagnostic` calls give; a plugin diagnostic carries its message and no rule name. */
export function ruleMessages(grit: string) {
	const found = grit.matchAll(/message\s*=\s*"((?:[^"\\]|\\.)*)"/g);
	return [...found].map((m) => (m[1] ?? "").replace(/\\(.)/g, "$1"));
}

/** The `<path>:<line>` of each plugin diagnostic in Biome's `--reporter=json` output whose message is one of `messages`. */
export function parseSites(json: string, messages: string[]) {
	return diagnosticsOf(json).flatMap((d) => {
		const isRule =
			d.category === "plugin" && messages.includes(d.message ?? "");
		if (!isRule || d.path === undefined) return [];
		return [`${d.path}:${d.line ?? 1}`];
	});
}

function sitesIn(tree: string, messages: string[]) {
	const ran = Bun.spawnSync(
		[
			"node_modules/.bin/biome",
			"lint",
			"--reporter=json",
			"--max-diagnostics=100000",
			"packages",
			".maestro",
		],
		{ cwd: tree },
	);
	// Biome exits non-zero when it finds errors, so only an unreadable report is a failure.
	try {
		return parseSites(ran.stdout.toString(), messages);
	} catch {
		throw new Error(
			`biome lint gave no report: ${ran.stderr.toString().trim() || "no output"}`,
		);
	}
}

/** Lists `plugin` in the base's `biome.json` plugins, as the base predates a rule the head adds. */
function registerPlugin(tree: string, plugin: string) {
	const path = join(tree, "biome.json");
	const config: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!isRecord(config)) throw new Error("biome.json is not an object");
	const listed = Array.isArray(config.plugins) ? config.plugins : [];
	const entry = `./${plugin}`;
	if (listed.includes(entry)) return;
	writeFileSync(
		path,
		JSON.stringify({ ...config, plugins: [...listed, entry] }),
	);
}

function report(title: string, sites: string[]) {
	return [title, ...sites, `total: ${sites.length}`].join("\n");
}

async function main(grit: string, base: string | undefined) {
	const source = resolve(grit);
	const messages = ruleMessages(readFileSync(source, "utf8"));
	const root = process.cwd();
	console.log(report("tree", sitesIn(root, messages)));
	if (!base) return;
	const tree = await mkdtemp(join(tmpdir(), "maestro-sites-"));
	try {
		await unpackBase(base, tree);
		symlinkSync(join(root, "node_modules"), join(tree, "node_modules"));
		const inTree = relative(root, source);
		const target = join(tree, inTree);
		mkdirSync(dirname(target), { recursive: true });
		cpSync(source, target);
		registerPlugin(tree, inTree);
		console.log(report(`base ${base}`, sitesIn(tree, messages)));
	} finally {
		await rm(tree, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const [grit, base] = process.argv.slice(2);
	if (!grit) {
		console.error("usage: just lint-sites <rule.grit> [base]");
		process.exit(2);
	}
	await main(grit, base).catch((error: Error) => {
		console.error(error.message);
		process.exit(1);
	});
}
