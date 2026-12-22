import { stripVTControlCharacters } from "node:util";
import { type Bind, bubblewrap } from "../sandbox/index";
import type { CheckSpec } from "./config";
import type { Live } from "./live";

export const USAGE_EXIT = 3;
// The exit a line that runs past its timeout counts as, as `timeout(1)` gives.
const TIMEOUT_EXIT = 124;
const NOT_FOUND_EXIT = 127;
// The exit of a line that was sent SIGKILL: out of memory, `kill -9`, a hard timeout kill.
const KILLED_EXIT = 137;
/** Exits that mean the lines could not run, rather than that they found a fault; any other non-zero exit is a fault. */
export const FAILED_EXITS = [
	USAGE_EXIT,
	TIMEOUT_EXIT,
	NOT_FOUND_EXIT,
	KILLED_EXIT,
];
export const TAIL_LINES = 40;

export type Verdict = {
	outcome: "ok" | "rejected" | "failed";
	reason?: string;
};

type Ended = { code: number } | { signal: string };

const LANE_BASE_ENV = "MAESTRO_LANE_BASE";

export const CHECK_OUTPUT_ENV = "MAESTRO_CHECK_OUTPUT";

const CORES_ENV = "MAESTRO_CORES";

/** The env of a line: its own `env`, then the values maestro sets, which a config cannot override. */
export const checkEnv = (
	spec: CheckSpec,
	{ base, output, cores }: Pick<Sandboxed, "base" | "output" | "cores">,
) => ({
	...spec.env,
	[LANE_BASE_ENV]: base,
	...(output !== undefined && { [CHECK_OUTPUT_ENV]: output }),
	...(cores !== undefined && { [CORES_ENV]: String(cores) }),
});

export type Sandboxed = {
	dir: string;
	base: string;
	path: string;
	readOnly: Bind[];
	writable: Bind[];
	/** Called before each line's sandbox starts. */
	renew: () => void;
	/** Host directories seen through a layer whose writes die with the sandbox. */
	overlays: Bind[];
	output?: string;
	/** The running check's share of the machine (ADR 0025). */
	cores?: number;
	live: Live;
	log: string[];
};

type LineStart = { line: number; of: number; run: string };

type LineEnd = LineStart & { ended: string; output: string[] };

type LineHooks = {
	start?: (start: LineStart) => void;
	end?: (end: LineEnd) => void;
};

// In code points.
const REASON_LINE_MAX = 200;
const CONTROL = /\p{Cc}/gu;

export const lastLine = (output: readonly string[]) =>
	output
		.flatMap((chunk) => chunk.split("\n"))
		.map((l) => stripVTControlCharacters(l).replace(CONTROL, " ").trim())
		.findLast(Boolean);

function reasonOf(what: string, output: readonly string[]): string {
	const last = lastLine(output);
	return last === undefined
		? what
		: `${what}: ${[...last].slice(0, REASON_LINE_MAX).join("")}`;
}

export const tailOf = (output: readonly string[]) =>
	output.join("\n").split("\n").slice(-TAIL_LINES).join("\n");

export const pathBinds = (...paths: string[][]): Bind[] =>
	[...new Set(paths.flat())].map((src) => ({ src }));

// `deadline` is an epoch millisecond.
async function runLine(
	s: Sandboxed,
	spec: CheckSpec,
	line: string,
	deadline: number | undefined,
): Promise<Ended> {
	s.renew();
	const proc = bubblewrap.start({
		lane: s.dir,
		// Stderr joins stdout, so the output keeps the order it arrived in.
		argv: ["sh", "-c", `exec 2>&1; ${line}`],
		env: { PATH: s.path, ...checkEnv(spec, s) },
		readOnly: [...s.readOnly, ...pathBinds(spec.readOnly)],
		writable: [...s.writable, ...pathBinds(spec.writable)],
		overlays: s.overlays,
	});
	s.live.stop = () => proc.kill();
	let late = false;
	const timer =
		deadline === undefined
			? undefined
			: setTimeout(
					() => {
						late = true;
						proc.kill().catch(() => {});
					},
					Math.max(0, deadline - Date.now()),
				);
	try {
		for await (const out of proc.stdout) s.log.push(out);
		const exit = await proc.exited;
		if (exit.stderr) s.log.push(exit.stderr.trimEnd());
		if (late) return { code: TIMEOUT_EXIT };
		return exit.code === null
			? { signal: String(exit.signal) }
			: { code: exit.code };
	} finally {
		clearTimeout(timer);
	}
}

const how = (ended: Ended) =>
	"code" in ended
		? `exited ${ended.code}`
		: `was killed by signal ${ended.signal}`;

const couldNotRun = (ended: Ended) =>
	!("code" in ended) || FAILED_EXITS.includes(ended.code);

/**
 * A reason starts with `label`, as `<label> line 2 exited 1`, and ends with the failing line's last non-blank output, as
 * `: <line>`.
 */
export async function runLines(
	s: Sandboxed,
	label: string,
	spec: CheckSpec,
	hooks: LineHooks = {},
): Promise<Verdict> {
	const deadline =
		spec.timeout === undefined ? undefined : Date.now() + spec.timeout;
	for (const [i, line] of spec.lines.entries()) {
		if (s.live.cancelled) return { outcome: "failed", reason: "cancelled" };
		s.log.push(`$ ${line}`);
		const from = s.log.length;
		const start = { line: i + 1, of: spec.lines.length, run: line };
		hooks.start?.(start);
		const ended = await runLine(s, spec, line, deadline);
		const output = s.log.slice(from);
		hooks.end?.({ ...start, ended: how(ended), output });
		const what = `${label} line ${i + 1} ${how(ended)}`;
		s.log.push(`[${what}]`);
		if ("code" in ended && ended.code === 0) continue;
		const failed = couldNotRun(ended) || s.live.cancelled;
		return {
			outcome: failed ? "failed" : "rejected",
			reason: reasonOf(what, output),
		};
	}
	return { outcome: "ok" };
}
