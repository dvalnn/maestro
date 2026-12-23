import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Settled } from "@maestro/sdk";
import type { buildIr } from "@maestro/testkit";
import { pack } from "../../../scripts/pack";
import { EXAMPLE_REQUEST } from "../src/repair";
import { BASE, PROFILES, profilesOn, setup } from "./setup";

const MAESTRO = join(import.meta.dir, "../../../packages/cli/src/maestro.ts");
export const RUNTIME = { harness: "pi", model: "none" };
export const REVIEW = [
	"classics.panel_review",
	"--request",
	EXAMPLE_REQUEST,
	"--change",
	"c.x",
];
export const BUILD = [
	"classics.build_then_repair",
	"--request",
	EXAMPLE_REQUEST,
];
export let root: string;
export let target: string;
export let config: Record<string, unknown>;

export const configure = (over: Record<string, unknown> = {}) =>
	Bun.write(
		join(root, ".maestro/config.yaml"),
		JSON.stringify({ ...config, ...over }),
	);

export function stagedOutputs(scripted: Record<string, unknown>) {
	const outputs = mkdtempSync(join(root, "outputs-"));
	for (const [path, value] of Object.entries(scripted)) {
		mkdirSync(join(outputs, path, ".."), { recursive: true });
		writeFileSync(
			join(outputs, path),
			typeof value === "string" ? value : JSON.stringify(value),
		);
	}
	return outputs;
}

/** What a command prints to a pipe, or those of its lines `kept` matches under a table's header, as one transcript section. */
export function pipedSection(name: string, out: string, kept?: RegExp) {
	const lines = out
		.trimEnd()
		.split("\n")
		.filter((line, i) => i === 0 || !kept || kept.test(line));
	const columns = Math.max(...lines.map((line) => line.length)) + 1;
	return {
		name,
		columns,
		shown: lines.join("\n"),
	};
}

export const stubPreset = () =>
	Bun.write(
		join(root, ".maestro/presets/stub.yaml"),
		`profiles:\n${PROFILES.map((p) => `  ${p}: { runtime: !replace { harness: stub, model: none } }\n`).join("")}`,
	);

export async function maestro(
	args: string[],
	env: Record<string, string> = {},
) {
	const run = Bun.spawn([process.execPath, MAESTRO, ...args], {
		cwd: root,
		env: {
			PATH: process.env.PATH,
			XDG_DATA_HOME: join(root, "data"),
			XDG_CONFIG_HOME: join(root, "config"),
			...env,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(run.stdout).text(),
		new Response(run.stderr).text(),
		run.exited,
	]);
	return { out, err, code };
}

/** Makes `root`, `target` and `config` for the test file that calls it, and drops them after its last test. */
export function useWorkspace() {
	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "classics-cli-"));
		({ target } = await setup("t1", root, RUNTIME));
		config = {
			packs: [await pack(join(import.meta.dir, ".."), join(root, "pack"))],
			target: {
				repo: target,
				base: BASE,
				checks: { test: { run: "sh test.sh", hint: "the tests" } },
			},
			profiles: profilesOn(RUNTIME),
		};
		await configure();
	});
	afterEach(() => configure());
	afterAll(() => rmSync(root, { recursive: true, force: true }));
}

export function field(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null) return undefined;
	return Object.getOwnPropertyDescriptor(value, key)?.value;
}

export function array(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

export function textField(value: unknown, key: string) {
	const result = field(value, key);
	if (typeof result !== "string")
		throw new Error(`expected string field ${key}`);
	return result;
}

export async function composeEntry(args: string[]) {
	const { code, out } = await maestro(["compose", ...args, "--json"]);
	expect(code).toBe(0);
	const doc: unknown = JSON.parse(out);
	const ir = field(field(doc, "plan"), "ir");
	return {
		agents: array(field(doc, "agents")),
		nodes: array(field(ir, "nodes")),
		edges: array(field(ir, "edges")),
	};
}

export function checkOverrides(checks: Record<string, string>) {
	const named = Object.fromEntries(
		Object.entries(checks).map(([name, run]) => [name, { run, hint: name }]),
	);
	return ["-c", `target.checks=!replace ${JSON.stringify(named)}`];
}

export type Ir = ReturnType<typeof buildIr>;

// Written beside the `node_modules` its imports resolve through.
export function compositionFile(name: string, source: string) {
	const modules = join(root, "node_modules");
	if (!existsSync(modules))
		symlinkSync(join(import.meta.dir, "../../../node_modules"), modules);
	const file = join(root, `${name}.ts`);
	writeFileSync(file, source);
	return file;
}

const finding = (id: string) => ({
	id,
	where: "a.ts:1",
	issue: "breaks Reuse",
	cites: "Reuse",
});
export const [F1, F2, F3] = [finding("F1"), finding("F2"), finding("F3")];
export const found = [F1, F2, F3];
export const rulings = (...holds: string[]) =>
	found.map(({ id }) => ({
		id: `correctness/${id}`,
		holds: holds.includes(id),
		why: `why ${id}`,
	}));
export const ok = <T>(value: T): Settled<T> => ({ outcome: "ok", value });
