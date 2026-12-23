import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const nodeModules = join(import.meta.dir, "../../../node_modules");

function expectConsumerToTypeCheck(source: string) {
	const cwd = mkdtempSync(join(tmpdir(), "build-codes-"));
	try {
		symlinkSync(nodeModules, join(cwd, "node_modules"), "dir");
		writeFileSync(join(cwd, "consumer.ts"), source);
		const result = Bun.spawnSync(
			[
				join(nodeModules, ".bin/tsc"),
				"--noEmit",
				"--strict",
				"--skipLibCheck",
				"--target",
				"esnext",
				"--module",
				"esnext",
				"--moduleResolution",
				"bundler",
				"--types",
				"bun",
				"consumer.ts",
			],
			{ cwd },
		);
		const output = result.stdout.toString() + result.stderr.toString();
		expect(result.exitCode, output).toBe(0);
	} finally {
		rmSync(cwd, { force: true, recursive: true });
	}
}

test("build errors refuse unlisted codes and plain strings", () => {
	expectConsumerToTypeCheck(`
import { BuildError } from "@maestro/sdk";

declare const code: string;
const diagnostic = { message: "Build refused", hint: "Check the inputs" };
// @ts-expect-error No package lists this code.
new BuildError({ ...diagnostic, code: "ACME.unlisted" });
// @ts-expect-error The IR prefix does not admit arbitrary codes.
new BuildError({ ...diagnostic, code: "IR.reff" });
// @ts-expect-error A plain string need not be a listed code.
new BuildError({ ...diagnostic, code });
`);
});

test("an outside host can list a code without admitting typos", () => {
	expectConsumerToTypeCheck(`
import { BuildError } from "@maestro/sdk";

declare module "@maestro/sdk" {
	interface BuildCodes {
		"ACME.region": unknown;
	}
}

const diagnostic = { message: "Unsupported region", hint: "Choose a served region" };
const caught = new BuildError({ ...diagnostic, code: "ACME.region" });
new BuildError(caught.diagnostic);
// @ts-expect-error The host lists ACME.region, not ACME.regoin.
new BuildError({ ...diagnostic, code: "ACME.regoin" });
// @ts-expect-error The SDK still refuses typos after augmentation.
new BuildError({ ...diagnostic, code: "TYPE.prots" });
`);
});
