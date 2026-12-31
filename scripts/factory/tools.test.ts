import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tools } from "./tools";

const home = mkdtempSync(join(tmpdir(), "factory-tools-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

// As mise does, `bin-paths` of a missing version prints nothing and exits 0. The user's config aliases every version
// unless a trusted local `mise.toml` outranks it.
const bin = join(home, "mise");
writeFileSync(
	bin,
	`#!${process.execPath}
const fs = require('node:fs');
const [command, ...specs] = process.argv.slice(2);
if (command === '--no-config') { console.error('the settings of the user are gone'); process.exit(1); }
if (!process.env.MISE_STATE_DIR?.startsWith(process.cwd())) { console.error('state is left behind'); process.exit(1); }
const trusted = process.env.MISE_TRUSTED_CONFIG_PATHS === process.cwd();
const { MISE_OVERRIDE_CONFIG_FILENAMES: names = 'mise.toml', MISE_IGNORED_CONFIG_PATHS: ignored = '' } = process.env;
const loaded = trusted && names === 'mise.toml' && ignored === '';
const local = loaded && fs.existsSync('mise.toml') ? Bun.TOML.parse(fs.readFileSync('mise.toml', 'utf8')) : {};
const aliased = (spec) => { const [tool, version] = spec.split('@'); return local.tool_alias?.[tool]?.versions?.[version] !== version; };
const marker = (spec) => ${JSON.stringify(home)} + '/' + spec;
if (command === 'install') {
  if (specs.includes('bun@0.0.1')) { console.error('404 Not Found'); process.exit(1); }
  if (!specs.includes('just@0.0.2')) for (const s of specs) if (!aliased(s)) fs.writeFileSync(marker(s), '');
} else if (command === 'bin-paths') {
  for (const s of specs) {
    if (aliased(s)) console.log('/installs/aliased');
    else if (fs.existsSync(marker(s))) console.log('/installs/' + s.replace('@', '/'));
  }
} else if (command === 'ls-remote') {
  if ('MAESTRO_TM_TOKEN' in process.env || 'CLAUDE_CODE_OAUTH_TOKEN' in process.env) { console.error('a token reached mise'); process.exit(1); }
  if (!trusted || specs[0] !== '--json') { console.error('config files are not trusted'); process.exit(1); }
  console.log(JSON.stringify([{ version: '1.11.0' }, { version: '1.12.0', created_at: '2026-12-01T00:00:00Z' }]));
}
`,
);
chmodSync(bin, 0o755);

const pins = (bun: string, just: string) =>
	`[tools]\nbun = ${bun}\nnode = "26.15.1"\njust = ${just}\n`;
const directories = (config: string | undefined) =>
	tools(bin).directories(config, "c0ffee");

describe("the pinned tools", () => {
	test("installs what a cut pins and gives the directory of each version", async () => {
		expect(await directories(pins('"1.5.0"', '"1.60.0"'))).toEqual([
			"/installs/bun/1.5.0",
			"/installs/just/1.60.0",
		]);
		expect(await directories(pins('"1.4.0"', '"1.60.0"'))).toEqual([
			"/installs/bun/1.4.0",
			"/installs/just/1.60.0",
		]);
	});

	test("takes a prerelease, a `v`, and the version of a pin written as a table or a list of one", async () => {
		expect(
			await directories(pins('{ version = "1.5.0" }', '"1.61.0-rc.1"')),
		).toEqual(["/installs/bun/1.5.0", "/installs/just/1.61.0-rc.1"]);
		expect(await directories(pins('["1.5.0"]', '"v1.60.0"'))).toEqual([
			"/installs/bun/1.5.0",
			"/installs/just/1.60.0",
		]);
	});

	test.each([
		["MISE_OVERRIDE_CONFIG_FILENAMES", "other.toml"],
		["MISE_IGNORED_CONFIG_PATHS", tmpdir()],
	])("keeps the pins when the tick inherits %s", async (name, value) => {
		const inherited = process.env[name];
		process.env[name] = value;
		try {
			expect(await directories(pins('"1.5.0"', '"1.60.0"'))).toEqual([
				"/installs/bun/1.5.0",
				"/installs/just/1.60.0",
			]);
		} finally {
			if (inherited === undefined) delete process.env[name];
			else process.env[name] = inherited;
		}
	});

	test.each([
		["no mise.toml", undefined, "bun"],
		["no tools table", "[env]\n", "bun"],
		["no just", '[tools]\nbun = "1.5.0"\n', "just"],
		["latest", pins('"latest"', '"1.60.0"'), '"latest"'],
		["a range", pins('"1.5"', '"1.60.0"'), '"1.5"'],
		["a path", pins('"path:/tmp/x"', '"1.60.0"'), '"path:/tmp/x"'],
		[
			"a path after the version",
			pins('"1.5.0-a/.."', '"1.60.0"'),
			"1.5.0-a/..",
		],
		["a table of no exact version", pins('{ version = "1" }', '"1.60.0"'), "1"],
		["a version after a prefix", pins('"ref:1.5.0"', '"1.60.0"'), "ref:1.5.0"],
		[
			"a list of two",
			pins('["1.5.0", "1.4.0"]', '"1.60.0"'),
			'["1.5.0","1.4.0"]',
		],
		["no TOML", "<<<<<<< ours\n", "c0ffee"],
	])("refuses %s, naming the cut and the fault", async (_, config, fault) => {
		const refused = directories(config);
		await expect(refused).rejects.toThrow("mise.toml at c0ffee");
		await expect(refused).rejects.toThrow(fault);
	});

	test("refuses a version mise cannot install, with what mise printed", async () => {
		await expect(directories(pins('"0.0.1"', '"1.60.0"'))).rejects.toThrow(
			"404 Not Found",
		);
	});

	test("refuses when mise gives no directory for an installed pin", async () => {
		await expect(directories(pins('"9.0.0"', '"0.0.2"'))).rejects.toThrow(
			"just@0.0.2",
		);
	});

	test("lists the releases of a tool, a date only where mise gives one, and gives mise no token", async () => {
		const names = ["MAESTRO_TM_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];
		const inherited = names.map((name) => [name, process.env[name]] as const);
		for (const name of names) process.env[name] = "fake-token";
		try {
			expect(await tools(bin).releases("pi")).toEqual([
				{ version: "1.11.0" },
				{ version: "1.12.0", published: Date.UTC(2026, 11, 1) },
			]);
		} finally {
			for (const [name, value] of inherited)
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
		}
	});
});
