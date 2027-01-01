import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Host } from "@maestro/core/host";
import { shortId } from "@maestro/render-text/live";
import { fakeHost } from "@maestro/testkit";
import type { Section } from "@maestro/transcript";
import { main } from "../cli";
import type { Deps } from "../command";
import { DEMO, packOf, scratch } from "./packs";

const MAESTRO = join(import.meta.dir, "../maestro.ts");
const FINAL_NEWLINE = /\n$/;

export type Outcome = { code: number; out: string; err: string };
type Over = Partial<Deps> & { env?: Record<string, string> };
type CallRaw = (
	args: string[],
	over?: Over,
) => Promise<Outcome & { shown: string }>;

export const terminals = (columns: number) => {
	const terminal = () => ({ columns, rows: 40 });
	return { terminal, stderrTerminal: terminal };
};

/** Draws a transcript section as a terminal of `columns` shows it: both streams in the order written, with their color. */
export const sectionBy =
	(callRaw: CallRaw) =>
	async (
		name: string,
		columns: number,
		args: string[],
		over: Over = {},
	): Promise<Section & Outcome> => {
		const run = await callRaw(args, { ...over, ...terminals(columns) });
		const shown = run.shown.replace(FINAL_NEWLINE, "");
		return { ...run, name, columns, shown };
	};

export async function world() {
	const root = await scratch();
	const pack = join(root, "pack");
	await mkdir(pack);
	await packOf(join(DEMO, "index.ts"), pack);
	const cwd = join(root, "ws");
	await mkdir(join(cwd, ".maestro"), { recursive: true });
	await Bun.write(join(cwd, ".maestro/config.yaml"), `packs:\n  - ${pack}\n`);
	const env = {
		XDG_DATA_HOME: join(root, "data"),
		XDG_CONFIG_HOME: join(root, "config"),
		// the caller's FORCE_COLOR must not color a spawned child's piped output
		FORCE_COLOR: "",
	};
	const callRaw = async (
		args: string[],
		over: Over = {},
	): Promise<Outcome & { errBytes: Buffer; shown: string }> => {
		const out: string[] = [];
		const shown: string[] = [];
		const err: Buffer[] = [];
		const code = await main(args, {
			hosts: [fakeHost()],
			cwd,
			stdout: (line) => {
				out.push(`${line}\n`);
				shown.push(`${line}\n`);
			},
			stdoutBytes: (bytes) => {
				out.push(new TextDecoder().decode(bytes));
				shown.push(new TextDecoder().decode(bytes));
			},
			stderrBytes: (bytes) => {
				err.push(Buffer.from(bytes));
				shown.push(new TextDecoder().decode(bytes));
			},
			stderr: (line) => {
				err.push(Buffer.from(`${line}\n`));
				shown.push(`${line}\n`);
			},
			selfCommand: [process.execPath, MAESTRO],
			...over,
			env: { ...env, ...over.env },
		});
		const written = out.join("");
		const errText = Buffer.concat(err).toString();
		return {
			code,
			out: written.replace(FINAL_NEWLINE, ""),
			err: errText.replace(FINAL_NEWLINE, ""),
			errBytes: Buffer.concat(err),
			shown: shown.join(""),
		};
	};
	const call = async (
		...args: Parameters<typeof callRaw>
	): Promise<Outcome> => {
		const { code, out, err } = await callRaw(...args);
		return { code, out, err };
	};
	const spawn = (args: string[], script = MAESTRO) =>
		Bun.spawn([process.execPath, script, ...args], {
			cwd,
			env: { ...process.env, ...env },
			stdout: "pipe",
			stderr: "pipe",
		});
	const section = sectionBy(callRaw);
	return { root, pack, cwd, env, call, callRaw, section, spawn };
}

export const idOf = ({ err }: Outcome) =>
	/^concert (\S+)$/m.exec(err)?.[1] ?? "";
export const json = (outcome: Outcome) => JSON.parse(outcome.out);
export const configValues = (outcome: Outcome): Record<string, unknown> =>
	Object.fromEntries(
		json(outcome).values.map((row: { key: string; value: unknown }) => [
			row.key,
			row.value,
		]),
	);

const SHOWN = 8;
export const shortOf = (id: string) => shortId(id).slice(0, SHOWN);
const LABEL = 11;

export const closingOf = (
	id: string,
	outcome: string,
	...rows: (readonly [label: string, value: string])[]
) =>
	new RegExp(
		`(?:^|\n)concert {4}${shortOf(id)}  ${outcome}  \\S+(?: · \\S+ tok)?${rows
			.map(
				([label, value]) => `\\n${RegExp.escape(label.padEnd(LABEL) + value)}`,
			)
			.join("")}$`,
	);

export const FIRST = { outcome: "ok", outputs: { text: "hi" } } as const;
export const ECHO = { outcome: "ok", outputs: { text: "done" } } as const;

export const hostOf = (echo: object = ECHO, over: object = {}): Host =>
	fakeHost({
		steps: { first: [FIRST], "echo/echo": [echo as never] },
		...over,
	});

// With no host given, `world().call` uses `fakeHost()`, whose nodes have no scripted steps, so `perform GREET` settles
// `failed`. A test that overrides `hosts`, as with `builtinHosts`, needs `hostOf()` beside it to register `fake.task`.
export const GREET = ["demo.greet", "--name", "x"];
