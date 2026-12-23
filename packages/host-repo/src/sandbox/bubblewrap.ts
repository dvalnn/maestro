import {
	accessSync,
	closeSync,
	constants,
	openSync,
	readdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { bwrapArgs, mountPlan, SYSTEM_FILES } from "./plan";
import {
	type ExitStatus,
	type Mount,
	type SandboxBackend,
	type SandboxedProcess,
	type SandboxSpec,
	SandboxUnavailable,
} from "./types";

const ID_VAR = "MAESTRO_SANDBOX_ID";
// The shell every agent runs under. Claude Code picks its shell from `SHELL`, and without it prefers zsh.
const SANDBOX_SHELL = "/bin/bash";
const STDERR_TAIL = 64 * 1024;
// Values shorter than this are not masked, so a short credential cannot garble the output it appears in.
const MIN_MASKED_LENGTH = 8;
const KILL_WAIT_MS = 2500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Live processes whose environment carries the run id: bwrap, its init and every descendant, whatever their pgid. */
export function runProcesses(id: string): number[] {
	const pids: number[] = [];
	for (const p of readdirSync("/proc")) {
		if (!/^\d+$/.test(p) || +p === process.pid) continue;
		try {
			if (
				!readFileSync(`/proc/${p}/environ`, "latin1").includes(
					`${ID_VAR}=${id}`,
				)
			)
				continue;
			const state = readFileSync(`/proc/${p}/stat`, "utf8").match(
				/\) (\S)/,
			)?.[1];
			if (state !== "Z") pids.push(+p);
		} catch {} // exited while scanning, or not ours
	}
	return pids;
}

export function isExecutable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

let overlays: boolean | undefined;

/** Whether the installed bwrap can mount overlays (bwrap 0.10+), probed once by its help naming `--overlay-src`. */
export function canOverlay(): boolean {
	if (overlays === undefined) {
		const bwrap = Bun.which("bwrap");
		overlays =
			bwrap !== null &&
			Bun.spawnSync([bwrap, "--help"])
				.stdout.toString()
				.includes("--overlay-src");
	}
	return overlays;
}

function killQuietly(pid: number) {
	try {
		process.kill(pid, "SIGKILL");
	} catch {} // exited since it was listed
}

function redactor(values: readonly string[]) {
	const needles = new Set<string>();
	for (const v of values) {
		if (v.length < MIN_MASKED_LENGTH) continue;
		needles.add(v);
		needles.add(JSON.stringify(v).slice(1, -1)); // the form it takes inside a JSON string
	}
	return (s: string) =>
		[...needles].reduce((acc, n) => acc.replaceAll(n, "[redacted]"), s);
}

async function* lines(
	stream: ReadableStream<Uint8Array>,
	redact: (s: string) => string,
) {
	const decoder = new TextDecoder();
	let buf = "";
	for await (const chunk of stream) {
		buf += decoder.decode(chunk, { stream: true });
		let i = buf.indexOf("\n");
		while (i >= 0) {
			yield redact(buf.slice(0, i).replace(/\r$/, ""));
			buf = buf.slice(i + 1);
			i = buf.indexOf("\n");
		}
	}
	buf += decoder.decode();
	if (buf) yield redact(buf);
}

// The copies are opened here, so each sandbox reads the system files as they are when it starts.
function spawnWithCopies(
	cmd: string[],
	plan: Mount[],
	env: Record<string, string>,
	stdin: "ignore" | "pipe",
) {
	const copies: number[] = [];
	try {
		for (const m of plan)
			if (m.kind === "copy") copies.push(openSync(m.src, "r"));
		return Bun.spawn(cmd, { stdio: [stdin, "pipe", "pipe", ...copies], env });
	} finally {
		for (const fd of copies) closeSync(fd); // the child holds its own
	}
}

function spawnBwrap(
	cmd: string[],
	plan: Mount[],
	env: Record<string, string>,
	stdin: SandboxSpec["stdin"],
) {
	const child = spawnWithCopies(
		cmd,
		plan,
		env,
		stdin === undefined ? "ignore" : "pipe",
	);
	if (stdin !== undefined) {
		const sink = child.stdin as import("bun").FileSink;
		sink.write(stdin);
		// Always close stdin, or the agent waits for more input. EPIPE means bwrap died early; the exit status reports that.
		Promise.resolve(sink.end()).catch(() => {});
	}
	return {
		process: child,
		stdout: child.stdout as ReadableStream<Uint8Array>,
		stderr: child.stderr as ReadableStream<Uint8Array>,
	};
}

function start(spec: SandboxSpec, systemFiles: string[]): SandboxedProcess {
	const bwrap = Bun.which("bwrap");
	if (!bwrap)
		throw new SandboxUnavailable(
			"bubblewrap (bwrap) is not on PATH. Install bubblewrap",
		);
	if (!isExecutable(SANDBOX_SHELL))
		throw new SandboxUnavailable(
			`${SANDBOX_SHELL} is missing or not executable, and every sandbox runs under it. Install bash at ${SANDBOX_SHELL}`,
		);
	if (spec.overlays?.length && !canOverlay())
		throw new SandboxUnavailable(
			"bubblewrap (bwrap) cannot mount overlays. Upgrade bubblewrap to 0.10 or later",
		);
	const plan = mountPlan(spec, systemFiles); // validates the mount policy before anything runs
	const args = bwrapArgs(plan, spec.argv);

	const id = crypto.randomUUID();
	const redact = redactor([
		...Object.values(spec.secrets ?? {}),
		...(spec.masked ?? []),
	]);
	// bwrap is spawned with exactly this environment and passes it on. No --clearenv/--setenv, so values never
	// reach argv.
	const env = {
		PATH: "/usr/bin:/bin",
		HOME: "/tmp",
		...spec.env,
		...spec.secrets,
		SHELL: SANDBOX_SHELL,
		[ID_VAR]: id,
	};
	const {
		process: child,
		stdout,
		stderr: errors,
	} = spawnBwrap([bwrap, ...args], plan, env, spec.stdin);

	let stderr = "";
	const drained = (async () => {
		for await (const c of errors)
			stderr = (stderr + new TextDecoder().decode(c)).slice(-STDERR_TAIL);
	})();
	const exited: Promise<ExitStatus> = (async () => {
		await child.exited;
		await drained;
		return {
			code: child.exitCode,
			signal: child.signalCode,
			stderr: redact(stderr),
		};
	})();

	const proc: SandboxedProcess = {
		id,
		stdout: lines(stdout, redact),
		exited,
		async kill() {
			child.kill("SIGKILL"); // --die-with-parent reaps the pid namespace, and with it the tree
			// A kill during bwrap's startup lands before die-with-parent is set, so what survives is killed by id.
			const end = performance.now() + KILL_WAIT_MS;
			let left = runProcesses(id);
			while (left.length && performance.now() < end) {
				for (const pid of left) killQuietly(pid);
				await sleep(50);
				left = runProcesses(id);
			}
			if (left.length)
				throw new Error(
					`sandbox processes survived the kill, pids ${left.join(", ")}`,
				);
			await exited;
		},
	};
	return proc;
}

/** @param systemFiles the host's single files every sandbox of this backend sees, at the same paths. */
export const createBubblewrap = (
	systemFiles: string[] = SYSTEM_FILES,
): SandboxBackend => ({ start: (spec) => start(spec, systemFiles) });

export const bubblewrap = createBubblewrap();
