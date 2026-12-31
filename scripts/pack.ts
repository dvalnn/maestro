// Builds the pack in <dir> into <out>, else <dir>/dist: its bundle with its own SDK copy (ADR 0002), its manifest, its
// README, its profiles and its skills.
import { existsSync, statSync } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
	bundlerMessage,
	GLUE_FILE,
	glue,
	requireOneFile,
	SDK_VERSION,
} from "@maestro/sdk/loader";

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const ENTRY = "index.js";
const SOURCE = "src/index.ts";
// A pack whose main export leaves out functions its code nodes run exports them here, for the loader to name.
const OWN_ENTRY = "src/pack.ts";
const README = "README.md";
const PACKAGE = "package.json";
const SHIPPED_DIRS = ["profiles", "skills"];

function fail(what: string, fix: string): never {
	throw new Error(`${what}\n${fix}`);
}

async function versionOf(root: string): Promise<string> {
	if (!existsSync(root) || !statSync(root).isDirectory())
		fail(`${root} is not a directory`, "Pass the pack's source dir");
	for (const file of [SOURCE, README, PACKAGE])
		if (!existsSync(join(root, file)))
			fail(`${file} is missing`, `Create ${join(root, file)}`);
	const pkg = join(root, PACKAGE);
	const { version } = await Bun.file(pkg)
		.json()
		.catch(() => fail(`${PACKAGE} is not JSON`, `Fix ${pkg}`));
	if (typeof version !== "string" || !version)
		fail(`${PACKAGE} has no version`, `Set "version" in ${pkg}`);
	return version;
}

async function bundleOf(root: string): Promise<Blob> {
	const source = existsSync(join(root, OWN_ENTRY)) ? OWN_ENTRY : SOURCE;
	const entry = join(root, GLUE_FILE);
	const built = await Bun.build({
		entrypoints: [entry],
		files: { [entry]: glue(`./${source}`) },
		target: "bun",
		format: "esm",
		metafile: true,
		// Without whitespace, Bun writes each source path as a comment, and the bundle would follow the checkout's path.
		minify: { whitespace: true },
		throw: false,
	});
	const [bundle] = built.outputs;
	if (built.success && bundle) {
		requireOneFile(built);
		return bundle;
	}
	const file = built.logs.find((l) => l.position)?.position?.file;
	return fail(
		bundlerMessage(built.logs) || "the bundler wrote nothing",
		`Check ${file ?? join(root, source)}`,
	);
}

/** Nothing is written until the whole build has succeeded; each link is kept as written. */
export async function pack(dir: string, out = join(dir, "dist")) {
	const root = resolve(dir);
	const version = await versionOf(root);
	const bundle = await bundleOf(root);
	const manifest = {
		id: basename(root),
		version,
		entry: ENTRY,
		sdk: `^${SDK_VERSION}`,
	};
	await mkdir(out, { recursive: true });
	await Bun.write(join(out, ENTRY), bundle);
	await Bun.write(join(out, README), Bun.file(join(root, README)));
	await Bun.write(
		join(out, "maestro-pack.json"),
		`${JSON.stringify(manifest, null, "\t")}\n`,
	);
	for (const name of SHIPPED_DIRS) {
		await rm(join(out, name), { recursive: true, force: true });
		if (existsSync(join(root, name)))
			await cp(join(root, name), join(out, name), {
				recursive: true,
				// A relative link stays relative, so a self-contained extras directory stays self-contained.
				verbatimSymlinks: true,
			});
	}
	return out;
}

if (import.meta.main) {
	const [dir, out, ...rest] = process.argv.slice(2);
	if (dir === undefined || rest.length) {
		console.error("usage: bun scripts/pack.ts <pack dir> [<out dir>]");
		process.exit(EXIT_USAGE);
	}
	try {
		console.log(await pack(dir, out));
	} catch (error) {
		console.error(
			`cannot pack ${dir}: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exit(EXIT_FAILED);
	}
}
