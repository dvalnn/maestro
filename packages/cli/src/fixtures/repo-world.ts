import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StubStep } from "@maestro/host-repo/harness";
import { until } from "@maestro/transcript";
import { builtinHosts } from "../hosts";
import { scratch } from "./packs";
import { json, sectionBy, world } from "./world";

export const GIT_ENV = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_AUTHOR_NAME: "op",
	GIT_AUTHOR_EMAIL: "op@x",
	GIT_COMMITTER_NAME: "op",
	GIT_COMMITTER_EMAIL: "op@x",
};

export function gitIn(cwd: string, ...args: string[]) {
	const run = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV });
	if (run.exitCode !== 0) throw new Error(`git ${args[0]}: ${run.stderr}`);
	return run.stdout.toString().trim();
}

export async function toyTarget(): Promise<string> {
	const target = await scratch();
	gitIn(target, "init", "-q", "-b", "main");
	gitIn(target, "commit", "-q", "--allow-empty", "-m", "one");
	return target;
}

export function profileIn(
	cwd: string,
	name: string,
	yaml: string,
	files: Record<string, string> = {},
) {
	const dir = join(cwd, ".maestro/profiles", name);
	mkdirSync(dir, { recursive: true });
	for (const [path, text] of Object.entries({ "profile.yaml": yaml, ...files }))
		writeFileSync(join(dir, path), text);
}

export const SMOKE_RUNTIME = (harness: string, model = "none") =>
	`profiles:\n  smoke:\n    runtime:\n      harness: ${harness}\n      model: ${model}\n`;

export async function repoWorld(extra = "", env: Record<string, string> = {}) {
	const w = await world();
	const target = await toyTarget();
	writeFileSync(
		join(w.cwd, ".maestro/config.yaml"),
		`target:\n  repo: ${target}\n  base: main\n${extra}`,
	);
	profileIn(w.cwd, "smoke", "instructions: instructions.md\n", {
		"instructions.md": "terse",
	});
	const stubbed = builtinHosts({ ...process.env, ...env });
	const call = (args: string[], over: Parameters<typeof w.call>[1] = {}) =>
		w.call(args, { hosts: stubbed, ...over });
	const section = sectionBy((args, over) =>
		w.callRaw(args, { hosts: stubbed, ...over }),
	);
	return { ...w, call, section, target };
}

const KEPT = `import { changeset, check, fresh, seat } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";
export const kept = composition("kept", { examples: [{}] }, () => {
	const edited = check(fresh(), { run: "echo sealed > sealed.txt" }, { label: "edit" });
	const saved = changeset(edited.out.lane);
	seat("smoke")({ label: "build", task: "edit", lane: fresh() });
	return saved;
});
`;

const TOOL: StubStep = {
	emit: { type: "tool", name: "bash", input: { command: "just test" } },
};
const KEPT_STEPS: StubStep[] = [
	{ write: "a.txt", content: "one\ntwo\n" },
	{ emit: { type: "usage", tokens_in: 900, tokens_out: 60 } },
	TOOL,
	TOOL,
	{ hang: true },
];

const source = (path: string) => JSON.stringify(join(import.meta.dir, path));
const keptScript = (
	now: number,
) => `import { main } from ${source("../cli.ts")};
import { repoHost } from ${source("../../../host-repo/src/host/index.ts")};
import { stubHarness } from ${source("../../../host-repo/src/harness/stub.ts")};
Date.now = () => ${now};
Bun.randomUUIDv7 = () => "01a154df-b99f-7abc-8def-0123456789ab";
process.exit(await main(process.argv.slice(2), {
	hosts: [repoHost({ harnesses: [stubHarness(${JSON.stringify(KEPT_STEPS)})] })],
	cwd: process.cwd(), env: process.env, stdout: console.log, stderr: console.error,
}));
`;

/**
 * Performs a concert in a process of its own, which `kill` can stop, with its clock still at `now` and a fixed id.
 * Resolves once it has a changeset and an agent hangs on unfinished work.
 */
export async function performKept(
	w: Awaited<ReturnType<typeof repoWorld>>,
	now: number,
) {
	await Bun.write(join(w.target, "a.txt"), "old\n");
	gitIn(w.target, "add", "a.txt");
	gitIn(w.target, "commit", "-qm", "two");
	const dir = await scratch();
	const file = join(dir, "kept.ts");
	const script = join(dir, "maestro.ts");
	await Bun.write(file, KEPT);
	await Bun.write(script, keptScript(now));
	const child = w.spawn(["perform", file], script);
	const stop = async () => {
		child.kill();
		await child.exited;
	};
	let id = "";
	let changeset = { name: "", path: "" };
	try {
		await until(async () => {
			const [row] = json(await w.call(["ls", "--json"]));
			if (!row) return false;
			const doc = json(await w.call(["ls", row.id, "--json"]));
			const build = doc.instances.find(
				(i: { name: string }) => i.name === "build",
			);
			if (!doc.changeset || build?.repeats?.count !== 2) return false;
			id = row.id;
			changeset = doc.changeset;
			return true;
		}, 5000);
	} catch (error) {
		await stop();
		throw error;
	}
	return { id, changeset, stop };
}
