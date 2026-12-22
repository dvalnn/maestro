import { setSystemTime, spyOn } from "bun:test";

/**
 * Fixes the clock at `start`, moving only by `at`, and each new concert id to the next of a fixed sequence, until
 * `restore`. A process the code under test starts is not reached.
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
		at(ms: number) {
			setSystemTime(new Date(start + ms));
		},
		restore() {
			ids.mockRestore();
			setSystemTime();
		},
	};
}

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
