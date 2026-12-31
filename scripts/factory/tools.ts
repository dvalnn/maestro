// mise, which holds each version of a tool in its own directory: the one seam to it, as `maestro.ts` is maestro's.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_TOKENS } from "../../.maestro/forge";
import { isJson } from "../../.maestro/json";
import { run } from "./land";
import { message } from "./text";

const FACTORY = ["bun", "just"];
// Nothing else passes: the cut may be an agent's commit, and mise reads forms such as `path:<dir>` as host paths.
const EXACT = /^v?(\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)$/;

/**
 * Runs a command to its stdout with `env` over the runner's own environment, where `undefined` removes a variable.
 * @throws Error when it exits non-zero.
 */
export type Run = (
	cwd: string,
	command: string[],
	env: Record<string, string | undefined>,
) => Promise<string>;

export type Tools = {
	/**
	 * The directory of each named tool that `config`, the `mise.toml` of commit `cut`, pins, installed first.
	 * @throws Error when it pins no exact version of each, or mise cannot install one.
	 */
	directories(config: string | undefined, cut: string): Promise<string[]>;
	releases(tool: string): Promise<Release[]>;
};

/** `published` is in milliseconds since the epoch, absent when mise knows no date. */
export type Release = { version: string; published?: number };

function pinsOf(config: string, file: string) {
	let doc: unknown;
	try {
		doc = Bun.TOML.parse(config);
	} catch (error) {
		throw new Error(`${file} does not parse: ${message(error)}`);
	}
	return isJson(doc) && isJson(doc.tools) ? doc.tools : {};
}

type Pin = { tool: string; version: string };

// Of a table or a list of one, only the version passes on; no other option reaches mise.
function versionOf(pin: unknown) {
	const only = Array.isArray(pin) && pin.length === 1 ? pin[0] : pin;
	const version = isJson(only) ? only.version : only;
	return typeof version === "string" ? EXACT.exec(version)?.[1] : undefined;
}

function pinned(
	names: readonly string[],
	config: string | undefined,
	cut: string,
): Pin[] {
	const file = `mise.toml at ${cut}`;
	const pins = pinsOf(config ?? "", file);
	return names.map((tool) => {
		const version = versionOf(pins[tool]);
		if (version) return { tool, version };
		throw new Error(
			`${file} gives no exact version for ${tool}: ${JSON.stringify(pins[tool]) ?? "none"}\nPin it as x.y.z`,
		);
	});
}

// A directory's config outranks the user's, so their settings still apply and no version alias of theirs swaps a pin.
function aliasFreeDir(pins: Pin[]) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-mise-")));
	const aliases = pins.map(
		({ tool, version }) =>
			`[tool_alias.${tool}.versions]\n"${version}" = "${version}"\n`,
	);
	writeFileSync(join(dir, "mise.toml"), aliases.join(""));
	return dir;
}

type Mise = (...args: string[]) => Promise<string>;

async function withMise<T>(
	bin: string,
	pins: Pin[],
	exec: Run,
	work: (mise: Mise) => Promise<T>,
) {
	const dir = aliasFreeDir(pins);
	// The ceiling keeps out configs that others may write above the directory. An inherited filename override or ignored
	// path would hide the directory's own config. A private state directory takes the notes mise leaves on it.
	const env = {
		MISE_TRUSTED_CONFIG_PATHS: dir,
		MISE_CEILING_PATHS: join(dir, ".."),
		MISE_OVERRIDE_CONFIG_FILENAMES: "mise.toml",
		MISE_IGNORED_CONFIG_PATHS: "",
		MISE_STATE_DIR: join(dir, "state"),
	};
	try {
		return await work((...args) => exec(dir, [bin, ...args], env));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function locate(mise: Mise, pins: Pin[]) {
	const specs = pins.map(({ tool, version }) => `${tool}@${version}`);
	await mise("install", ...specs);
	// Exits 0 and prints nothing for a version that is not installed.
	const paths = (await mise("bin-paths", ...specs)).split("\n").filter(Boolean);
	if (paths.length !== specs.length)
		throw new Error(
			`mise gives no directory for one of ${specs.join(" ")}\nCheck \`mise --no-config bin-paths ${specs.join(" ")}\``,
		);
	return paths;
}

function releasesIn(listed: string): Release[] {
	const rows: unknown = JSON.parse(listed);
	if (!Array.isArray(rows))
		throw new Error("`mise ls-remote --json` printed no list of releases");
	return rows.filter(isJson).map(({ version, created_at }) => {
		const published = Date.parse(String(created_at));
		return {
			version: String(version),
			published: Number.isNaN(published) ? undefined : published,
		};
	});
}

/** Installs `names` with the mise at `bin`, each command through `exec`. */
export function tools(
	bin = "mise",
	names: readonly string[] = FACTORY,
	exec: Run = run,
): Tools {
	return {
		directories: async (config, cut) => {
			const pins = pinned(names, config, cut);
			return withMise(bin, pins, exec, (mise) => locate(mise, pins));
		},
		releases: async (tool) => {
			const tokenless: Run = (cwd, command, env) =>
				exec(cwd, command, { ...env, ...NO_TOKENS });
			const listed = await withMise(bin, [], tokenless, (mise) =>
				mise("ls-remote", "--json", tool),
			);
			return releasesIn(listed);
		},
	};
}
