import { setSystemTime, spyOn } from "bun:test";

/**
 * Fixes what varies between runs, in this process, until `restore`: the clock stands at `start` and moves only by
 * `at`, and each new concert id is the next of a fixed sequence. A process the code under test starts is not reached.
 */
export function fixedRun(start: number) {
	let made = 0;
	const ids = spyOn(Bun, "randomUUIDv7").mockImplementation((() => {
		made += 1;
		const tail = Bun.hash(`concert ${made}`).toString(16).padStart(16, "0");
		return `01a154df-b99f-7${tail.slice(0, 3)}-8${tail.slice(3, 6)}-${tail.slice(4, 16)}`;
	}) as never);
	setSystemTime(new Date(start));
	return {
		/** Moves the clock to `ms` after the start. */
		at(ms: number) {
			setSystemTime(new Date(start + ms));
		},
		restore() {
			ids.mockRestore();
			setSystemTime();
		},
	};
}

/**
 * Waits until `seen` holds, awaiting it when it returns a promise and checking again after a pause of 2 ms or as long as the last check took, whichever is longer; throws, naming
 * `limit` and `seen`, when it does not hold within `limit` ms.
 */
export async function until(
	seen: () => boolean | Promise<boolean>,
	limit = 2000,
) {
	const start = performance.now();
	for (;;) {
		const began = performance.now();
		if (await seen()) return;
		const now = performance.now();
		if (now - start > limit)
			throw new Error(`not seen within ${limit} ms: ${seen}`);
		await Bun.sleep(Math.max(2, now - began));
	}
}
