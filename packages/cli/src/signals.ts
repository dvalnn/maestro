import { EXIT } from "./output";

/** The signals that stop a command, each with the code it exits with. */
export const STOP_EXITS = {
	SIGINT: EXIT.interrupted,
	SIGTERM: EXIT.terminated,
	SIGHUP: EXIT.hungUp,
} as const;

type StopSignal = keyof typeof STOP_EXITS;

/**
 * Runs `work`, whose signal aborts at the first of `signals`; `stopped` is then the exit code of that one. A second of
 * any of them finds no handler and kills the process, the way out of a stop that hangs.
 */
export async function stoppable<T>(
	signals: readonly StopSignal[],
	work: (signal: AbortSignal) => Promise<T>,
): Promise<{ result: T; stopped?: number }> {
	const abort = new AbortController();
	let stopped: number | undefined;
	const stops = signals.map((signal) => {
		const stop = () => {
			release();
			stopped = STOP_EXITS[signal];
			abort.abort();
		};
		return [signal, stop] as const;
	});
	const release = () => {
		for (const [signal, stop] of stops) process.off(signal, stop);
	};
	for (const [signal, stop] of stops) process.on(signal, stop);
	try {
		const result = await work(abort.signal);
		return { result, stopped };
	} finally {
		release();
	}
}
