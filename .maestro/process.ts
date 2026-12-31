export type Options = {
	cwd?: string;
	env?: Record<string, string | undefined>;
	signal?: AbortSignal;
};

// A killed process stays in its group until its parent reaps it.
const REAP_MS = 1000;
const REAP_POLL_MS = 10;

function killGroup(group: number) {
	try {
		process.kill(-group, "SIGKILL");
		return true;
	} catch (error) {
		if ((error as { code?: string }).code === "ESRCH") return false;
		throw error;
	}
}

async function endGroup(group: number) {
	const until = Date.now() + REAP_MS;
	while (killGroup(group) && Date.now() < until) await Bun.sleep(REAP_POLL_MS);
}

/**
 * Runs `command` as the leader of its own process group, and leaves no process of that group alive.
 * @throws the reason of `signal` once it aborts, without waiting for output that a grandchild holds open.
 */
export async function capture(
	command: string[],
	{ cwd, env, signal }: Options = {},
) {
	signal?.throwIfAborted();
	const child = Bun.spawn(command, {
		cwd,
		env,
		detached: true,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const { promise: aborted, reject } = Promise.withResolvers<never>();
	const abort = () => reject(signal?.reason);
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const [out, err, code] = await Promise.race([
			aborted,
			Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]),
		]);
		return { out, err, code };
	} finally {
		signal?.removeEventListener("abort", abort);
		await endGroup(child.pid);
	}
}
