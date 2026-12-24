import { type IrNode, isGroup } from "@maestro/ir";

/**
 * Whether time is held while these are the nodes of the running instances: an approval holds and no other leaf is
 * running. A group does not count (ADR 0028).
 */
export function isHeld(running: readonly IrNode[]): boolean {
	const leaves = running.filter((node) => !isGroup(node));
	return leaves.length > 0 && leaves.every((node) => node.kind === "approval");
}

/** Counts the time that is not held. `key` names an instance. */
export type WorkClock = {
	started(key: string, node: IrNode): void;
	settled(key: string): void;
	stop(): void;
};

/** Starts at zero, and calls `pass` once `timeout` ms are spent. */
export function workClock(timeout: number, pass: () => void): WorkClock {
	const running = new Map<string, IrNode>();
	let left = timeout;
	let since = performance.now();
	let timer: Timer | undefined = setTimeout(pass, left);
	const pause = () => {
		clearTimeout(timer);
		timer = undefined;
		left = Math.max(0, left - (performance.now() - since));
	};
	const go = () => {
		since = performance.now();
		timer = setTimeout(pass, left);
	};
	const update = () => {
		const held = isHeld([...running.values()]);
		if (held && timer) pause();
		if (!held && !timer) go();
	};
	return {
		started(key, node) {
			running.set(key, node);
			update();
		},
		settled(key) {
			running.delete(key);
			update();
		},
		stop: () => clearTimeout(timer),
	};
}
