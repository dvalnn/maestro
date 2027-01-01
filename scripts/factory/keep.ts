// The keep marks on the factory's ticket concerts, which spare them a broad prune (factory.md, Rules, Policy: Keep).
import type { Issue } from "../../.maestro/forge";
import { FACTORY_CONCERT_KINDS, ticketOf } from "./concerts";
import type { Concert, Maestro } from "./maestro";
import { message } from "./text";

export type Keeper = {
	/** Marks concert `id`, just started for a ticket. Never throws: `check` reports a failure. */
	started(id: string): Promise<void>;
	/** Marks the concerts of each ticket in `open`, and clears those of every other ticket. */
	sweep(open: readonly Issue[]): Promise<void>;
	/** @throws Error naming each concert whose mark could not be changed. */
	check(): void;
};

export function keeper({
	maestro,
	say,
	warn,
}: {
	maestro: Maestro;
	say: (line: string) => void;
	warn: (line: string) => void;
}): Keeper {
	const failed: string[] = [];
	let supported: Promise<boolean> | undefined;
	const fail = (id: string, keep: boolean, error: unknown) => {
		failed.push(id);
		warn(`cannot ${keep ? "keep" : "unkeep"} concert ${id}: ${message(error)}`);
	};
	const set = async (
		{ id, keep: held }: Pick<Concert, "id" | "keep">,
		keep: boolean,
	) => {
		if (held === keep) return;
		try {
			await maestro.keep(id, keep);
		} catch (error) {
			fail(id, keep, error);
		}
	};
	const probe = async () => {
		const has = await maestro.hasKeep();
		if (!has)
			say(
				"went on without keep marks: the installed maestro has none, so upgrade it",
			);
		return has;
	};
	const canKeep = () => (supported ??= probe());
	return {
		started: async (id) => {
			try {
				if (await canKeep()) await set({ id }, true);
			} catch (error) {
				fail(id, true, error);
			}
		},
		sweep: async (open) => {
			const wanted = new Set(open.map((i) => i.number));
			const lists = await Promise.all(
				FACTORY_CONCERT_KINDS.map((kind) => maestro.ofKind(kind)),
			);
			// Probed after the listing, so a maestro that cannot open the record fails the tick.
			if (!(await canKeep())) return;
			// One at a time, so that a first sweep does not start a process per concert at once.
			for (const concert of lists.flat()) {
				const ticket = ticketOf(concert.tour);
				if (ticket !== undefined) await set(concert, wanted.has(ticket));
			}
		},
		check: () => {
			if (failed.length === 0) return;
			throw new Error(
				`cannot change the keep mark of ${failed.join(", ")}\nThe next tick tries again`,
			);
		},
	};
}
