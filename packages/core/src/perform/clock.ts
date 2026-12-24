import { type IrNode, isGroup, type NodeInstance } from "@maestro/ir";
import { instanceKey } from "../shared";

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

/** What the time from epoch ms `at` counts as, until the next phase. */
export type Phase = { at: number; as: "working" | "held" | "stopped" };

/** The phases of an attempt from its events, oldest first. */
export function attemptPhases(
	events: readonly (NodeInstance & { at: number; type: string })[],
	nodes: ReadonlyMap<string, IrNode>,
): Phase[] {
	const running = new Map<string, IrNode>();
	return events.map((event) => {
		const node = nodes.get(event.node);
		if (event.type === "running" && node) running.set(instanceKey(event), node);
		if (event.type === "settled") running.delete(instanceKey(event));
		const held = isHeld([...running.values()]);
		return { at: event.at, as: held ? "held" : "working" };
	});
}

/** The phases of a gap from `at`, by when each approval left open was ruled on, `null` for one that was not. */
export function gapPhases(
	at: number,
	ruledAt: readonly (number | null)[],
): Phase[] {
	const ruled = ruledAt.filter((time) => time !== null);
	const held: Phase = { at, as: "held" };
	return ruled.length < ruledAt.length
		? [held]
		: [held, { at: Math.max(at, ...ruled), as: "stopped" }];
}

/** The ms each kind of phase takes up to `end`. A clock that stepped back counts no time twice. */
export function phaseTotals(
	phases: readonly Phase[],
	end: number,
): Record<Phase["as"], number> {
	const totals = { working: 0, held: 0, stopped: 0 };
	let from = Number.NEGATIVE_INFINITY;
	for (const [i, { at, as }] of phases.entries()) {
		from = Math.max(from, at);
		const to = Math.max(from, Math.min(end, phases[i + 1]?.at ?? end));
		totals[as] += to - from;
		from = to;
	}
	return totals;
}
