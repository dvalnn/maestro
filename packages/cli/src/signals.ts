import { constants } from "node:os";
import { SIGNAL_EXIT_BASE } from "./output";

type StopSignal = "SIGINT" | "SIGTERM" | "SIGHUP";

/**
 * Runs `work`, whose signal aborts at the first of `signals`; `stopped` is then the exit code of that one. A second of
 * the same kind finds no handler and kills the process, the way out of a stop that hangs.
 */
export async function stoppable<T>(
	signals: readonly StopSignal[],
	work: (signal: AbortSignal) => Promise<T>,
): Promise<{ result: T; stopped?: number }> {
	const abort = new AbortController();
	let stopped: number | undefined;
	const stops = signals.map((signal) => {
		const stop = () => {
			stopped ??= SIGNAL_EXIT_BASE + constants.signals[signal];
			abort.abort();
		};
		process.once(signal, stop);
		return [signal, stop] as const;
	});
	try {
		const result = await work(abort.signal);
		return { result, stopped };
	} finally {
		for (const [signal, stop] of stops) process.off(signal, stop);
	}
}
