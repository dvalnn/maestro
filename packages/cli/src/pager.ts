import type { Deps, Pager } from "./command";
import type { Environment } from "./config";

// `-F` quits when the output fits a screen, `-R` keeps color, `-X` leaves it shown.
const DEFAULT_PAGER = "less -FRX";
const DEFAULT_LESS = "FRX";
const DUMB_TERM = "dumb";
const SHELL_NOT_FOUND = 127;
// Git takes `cat` as no pager.
const NO_PAGER = "cat";

function pagerCommand(env: Environment): string | undefined {
	const command = (env.PAGER ?? DEFAULT_PAGER).trim();
	return command === "" || command === NO_PAGER ? undefined : command;
}

const ignore = () => {};

/**
 * Ctrl-C is ignored here while the pager runs, so the pager takes it and leaves the terminal as it likes.
 * @throws Error when the shell cannot be started.
 */
export function startPager(
	command: string,
	env: Readonly<Record<string, string>>,
): Pager {
	const child = Bun.spawn(["sh", "-c", command], {
		env,
		stdin: "pipe",
		stdout: "inherit",
		stderr: "inherit",
	});
	process.on("SIGINT", ignore);
	return {
		write(bytes) {
			try {
				child.stdin.write(bytes);
			} catch {
				// The reader quit before the end, as `q` does: what is left is dropped.
			}
		},
		async close() {
			try {
				await child.stdin.end();
			} catch {
				// Closed already.
			}
			const code = await child.exited;
			process.off("SIGINT", ignore);
			return code;
		},
	};
}

const defined = (env: Environment) =>
	Object.fromEntries(
		Object.entries(env).filter(
			(entry): entry is [string, string] => entry[1] !== undefined,
		),
	);

/** The pager starts at the first write, so a command that prints nothing opens none. */
export async function withPager<T>(
	deps: Deps,
	wanted: boolean,
	run: (deps: Deps) => Promise<T> | T,
): Promise<T> {
	const { startPager: start, env } = deps;
	const command =
		wanted && deps.terminal && env.TERM && env.TERM !== DUMB_TERM
			? pagerCommand(env)
			: undefined;
	if (!command || !start) return run(deps);
	let pager: Pager | undefined;
	let failed = false;
	const sent: Uint8Array[] = [];
	const write = (bytes: Uint8Array, direct: () => void) => {
		if (!pager && !failed) {
			try {
				pager = start(command, { LESS: DEFAULT_LESS, ...defined(env) });
			} catch {
				failed = true;
			}
		}
		if (pager) {
			sent.push(bytes);
			pager.write(bytes);
		} else direct();
	};
	try {
		return await run({
			...deps,
			stdout: (line) =>
				write(Buffer.from(`${line}\n`), () => deps.stdout(line)),
			stdoutBytes: (bytes) => write(bytes, () => deps.stdoutBytes(bytes)),
		});
	} finally {
		if ((await pager?.close()) === SHELL_NOT_FOUND) {
			deps.stderr(
				`PAGER=${command}: command not found\nSet PAGER to a pager that is installed, or empty to turn paging off`,
			);
			for (const bytes of sent) deps.stdoutBytes(bytes);
		}
	}
}
