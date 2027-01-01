// The folder of each bump run: `just bump-harness` writes it, and the tick reads it.
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { takeLock } from "@maestro/core";
import { isJson } from "../../.maestro/json";
import type { HarnessName } from "../record-fixtures";

/** `cache` is the factory's own cache folder. */
export type Run = { cache: string; harness: HarnessName; commit: string };

export type Outcome =
	| { outcome: "pushed" }
	| { outcome: "moved" }
	| { outcome: "failed"; step: string; text: string };

/** `died` ended with no outcome; `step` is the last one it entered, absent when it entered none. */
export type RunState =
	| { outcome: "none" }
	| { outcome: "running" }
	| { outcome: "died"; step?: string }
	| Outcome;

// How long a started run may take to hold its lock.
const START_MS = 60_000;

export const cacheOf = (env: NodeJS.ProcessEnv) =>
	join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "maestro-factory");

/** Returns what frees the lock of `harness`, else undefined when a bump of it runs. */
export function lockBump({ cache, harness }: Omit<Run, "commit">) {
	const dir = join(cache, "bumps");
	mkdirSync(dir, { recursive: true });
	return takeLock(join(dir, `${harness}.lock`));
}

export function isBumping(run: Omit<Run, "commit">) {
	const free = lockBump(run);
	free?.();
	return !free;
}

const fileIn = ({ cache, harness, commit }: Run, name: string) =>
	join(cache, "bumps", `${harness}-${commit}`, name);

export const logOf = (run: Run) => fileIn(run, "log");

/** Clears what an earlier run on the same commit left, but its log. */
export function begin(run: Run, now: number) {
	mkdirSync(fileIn(run, ""), { recursive: true });
	for (const name of ["result.json", "step"])
		rmSync(fileIn(run, name), { force: true });
	writeFileSync(fileIn(run, "started"), String(now));
}

export const enter = (run: Run, step: string) =>
	writeFileSync(fileIn(run, "step"), step);

export function finish(run: Run, outcome: Outcome) {
	const file = fileIn(run, "result.json");
	writeFileSync(`${file}.new`, JSON.stringify(outcome));
	renameSync(`${file}.new`, file);
}

const readIn = (run: Run, name: string) => {
	const file = fileIn(run, name);
	return existsSync(file) ? readFileSync(file, "utf8") : undefined;
};

function outcomeOf(run: Run): Outcome | undefined {
	const text = readIn(run, "result.json");
	if (text === undefined) return undefined;
	const doc: unknown = JSON.parse(text);
	if (isJson(doc)) {
		const { outcome, step, text } = doc;
		if (outcome === "pushed" || outcome === "moved") return { outcome };
		if (
			outcome === "failed" &&
			typeof step === "string" &&
			typeof text === "string"
		)
			return { outcome, step, text };
	}
	throw new Error(
		`${fileIn(run, "result.json")} holds no result of a bump\nRemove it, then run \`just bump-harness ${run.harness}\``,
	);
}

export function stateOf(run: Run, now: number): RunState {
	const settled = outcomeOf(run);
	if (settled) return settled;
	const started = readIn(run, "started");
	if (started === undefined) return { outcome: "none" };
	if (now - Number(started) < START_MS) return { outcome: "running" };
	if (isBumping(run)) return { outcome: "running" };
	// It may have settled since the first read.
	return outcomeOf(run) ?? { outcome: "died", step: readIn(run, "step") };
}
