import { type Records, Unkeepable } from "@maestro/core/perform";
import {
	type Command,
	FILTER_OPTIONS,
	isSet,
	type Options,
	RECORDED,
	stderrLook,
	textOf,
	type Values,
} from "./command";
import {
	ArgumentError,
	CliError,
	concertsLine,
	EXIT,
	jsonOf,
	NAME_CONCERT,
	parseTour,
	usageError,
} from "./output";
import { concertsOf, type Stored, withStore } from "./session";

const KEEP_OPTIONS = {
	...RECORDED,
	tour: {
		...FILTER_OPTIONS.tour,
		desc: "Every concert now on this tour and the tours under it; one that joins later needs its own mark",
	},
	clear: { type: "boolean", desc: "Take the mark off" },
} as const satisfies Options;

type Ask = { keep: boolean } & (
	| { named: readonly string[] }
	| { tour: string }
);

function keepChecked(values: Values, positionals: readonly string[]): Ask {
	const keep = !isSet(values, "clear");
	const tour = textOf(values, "tour");
	if (tour === undefined) {
		if (positionals.length === 0)
			throw new ArgumentError(
				"needs a concert or --tour",
				`${NAME_CONCERT}, or pass --tour <slug>`,
			);
		return { keep, named: positionals };
	}
	if (positionals.length > 0)
		throw usageError(
			"keep takes concert ids or --tour, not both",
			"Drop the ids, or drop --tour",
		);
	return { keep, tour: parseTour("--tour", tour) };
}

function setKeep(store: Records, ids: readonly string[], keep: boolean) {
	try {
		store.setKeep(ids, keep);
	} catch (error) {
		if (error instanceof Unkeepable) throw new CliError(error.message);
		throw error;
	}
}

function saidOf(ask: Ask, ids: readonly string[]): string {
	if ("tour" in ask && ids.length === 0)
		return `no concert is on tour ${ask.tour}\nList the tours with 'maestro tour'`;
	return ask.keep ? "marked to keep" : "no longer marked to keep";
}

async function kept(
	{ session: { deps }, store, values, json }: Stored,
	ask: Ask,
) {
	const concerts =
		"tour" in ask
			? store.concerts({ tour: ask.tour })
			: concertsOf(store, ask.named);
	const ids = concerts.map((c) => c.id);
	setKeep(store, ids, ask.keep);
	if (json) deps.stdout(jsonOf({ keep: ask.keep, concerts: ids }, deps));
	else
		deps.stderr(
			concertsLine(
				saidOf(ask, ids),
				ids,
				store.ids(),
				stderrLook(deps, values),
			),
		);
	return EXIT.ok;
}

export const keep: Command = {
	usage: "keep <concert>... | --tour <slug> [flags]",
	arguments: [["<concert>", "A concert, as 'maestro ls' lists it"]],
	options: KEEP_OPTIONS,
	examples: [
		["Keep two concerts", "maestro keep 7f3c2a 9b1d04"],
		[
			"Keep every concert now on a tour and the tours under it",
			"maestro keep --tour epic.story",
		],
		["Take the mark off a concert", "maestro keep --clear 7f3c2a"],
	],
	execute: (args, deps) =>
		withStore(
			{
				options: KEEP_OPTIONS,
				fix: "Flags are listed in 'maestro keep --help'",
				check: keepChecked,
			},
			args,
			deps,
			kept,
		),
};
