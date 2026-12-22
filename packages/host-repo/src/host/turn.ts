import {
	cpSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@maestro/core";
import { validator, violations } from "@maestro/ir";
import type { Lane, Standing } from "../lane/index";
import { attachmentPath } from "../profile/index";
import type { Bind } from "../sandbox/index";
import type { EncoreSetup } from "./config";
import { previousPath } from "./frame";
import type { Session } from "./store";
import { type Asked, rejection } from "./task";

// Under a session's home; names the directory of its attachments' copies.
const TURN_FILE = "turn.json";
const COPIES = "attachments-";

export type Turn = {
	task: string;
	attachments: Record<string, string>;
	commit: string;
	reply: string;
};

const TEXT = { type: "string" } as const;
type Kept = Turn & { copies: string };

const KEPT_SCHEMA = {
	type: "object",
	required: ["task", "attachments", "commit", "reply", "copies"],
	additionalProperties: false,
	properties: {
		task: TEXT,
		attachments: { type: "object", additionalProperties: TEXT },
		commit: TEXT,
		reply: TEXT,
		copies: { type: "string", pattern: `^${COPIES}` },
	},
} as const;

function digestOf(path: string): string {
	const stats = lstatSync(path);
	if (stats.isSymbolicLink()) return sha256Hex(`link\0${readlinkSync(path)}`);
	if (!stats.isDirectory()) return sha256Hex(readFileSync(path));
	const entries = readdirSync(path)
		.sort()
		.map((name) => `${name}\0${digestOf(join(path, name))}\0`);
	return sha256Hex(`dir\0${entries.join("")}`);
}

export const digests = (sources: Record<string, string>) =>
	Object.fromEntries(
		Object.entries(sources).map(([name, src]) => [
			name,
			digestOf(realpathSync(src)),
		]),
	);

const turnFile = (session: Session) => join(session.home, TURN_FILE);

function keptTurn(session: Session): Kept | undefined {
	const file = turnFile(session);
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
	return violations(validator(), KEPT_SCHEMA, value, () => file).length
		? undefined
		: (value as Kept);
}

export const hasTurn = (session: Session) => keptTurn(session) !== undefined;

function lastTurn(session: Session): Kept {
	const kept = keptTurn(session);
	if (!kept)
		throw new Error(
			`session ${session.id} has no readable last turn at '${turnFile(session)}'. Perform the composition anew`,
		);
	return kept;
}

function attachmentsSince(session: Session, last: Kept, now: Turn) {
	const parts: string[] = [];
	const readOnly: Bind[] = [];
	for (const [name, hash] of Object.entries(now.attachments)) {
		const before = last.attachments[name];
		if (before === hash) continue;
		if (before === undefined) {
			parts.push(`\`${attachmentPath(name)}\` new`);
			continue;
		}
		parts.push(
			`\`${attachmentPath(name)}\` changed, the earlier copy at \`${previousPath(name)}\``,
		);
		readOnly.push({
			src: join(session.home, last.copies, name),
			dst: previousPath(name),
		});
	}
	for (const name of Object.keys(last.attachments))
		if (!Object.hasOwn(now.attachments, name))
			parts.push(`\`${attachmentPath(name)}\` dropped`);
	return { line: parts.join("; "), readOnly };
}

export type RunFacts = {
	lane: Pick<Lane, "checkedOut" | "base" | "standing">;
	declaresOutputs: boolean;
};

function workingCopy(last: Turn, now: Turn, run: RunFacts, standing: Standing) {
	const { checkedOut, base } = run.lane;
	if (last.commit === now.commit)
		return checkedOut
			? `\`${now.commit}\`, the commit your last turn ended on, checked out fresh: a file outside it, such as an ignored one, is gone`
			: "unchanged";
	const moved = `was \`${last.commit}\`, now \`${now.commit}\`${checkedOut ? " checked out fresh" : ""}`;
	const gone = checkedOut
		? ", and a file outside it, such as an ignored one, is gone"
		: "";
	if (standing === "apart") {
		const from = base === now.commit ? last.commit : base;
		return `${moved}, on another history that does not hold your last commit; \`git diff ${from} ${now.commit}\` shows what changed${gone}`;
	}
	return `${moved}; \`git diff ${last.commit} ${now.commit}\` shows what changed${gone}`;
}

export async function continuation(
	session: Session,
	now: Turn,
	task: string,
	run: RunFacts,
): Promise<{ message: string; readOnly: Bind[] }> {
	const last = lastTurn(session);
	const standing = await run.lane.standing(last.commit);
	const attachments = attachmentsSince(session, last, now);
	const lines = [
		`- Task: ${last.task === now.task ? "unchanged" : "changed, the new text below"}.`,
		`- Attachments: ${attachments.line || "unchanged"}.`,
		`- Working copy: ${workingCopy(last, now, run, standing)}.`,
		...(run.declaresOutputs ? ["- Outbox: empty; write each file whole."] : []),
		"- /tmp: empty; scratch files there are gone.",
		...(last.reply === now.reply ? [] : ["- Contract: changed."]),
	];
	return {
		message: ["# Since your last turn", lines.join("\n"), "# Task", task].join(
			"\n\n",
		),
		readOnly: attachments.readOnly,
	};
}

export type ChatFacts = {
	asked: Asked;
	lane: Pick<Lane, "base" | "standing">;
	reads: boolean;
	start?: EncoreSetup["start"];
	/** Its profile's attachments. The graph's are unchanged, or this would be no chat turn. */
	own: ReadonlySet<string>;
};

const picked = (from: Record<string, string>, names: ReadonlySet<string>) =>
	Object.fromEntries(Object.entries(from).filter(([name]) => names.has(name)));

async function carriedOver(last: Turn, { lane, start }: ChatFacts) {
	if (!start || start.was === start.base || lane.base !== start.base)
		return false;
	const ends = await Promise.all([
		lane.standing(start.commit),
		lane.standing(last.commit, start.result),
	]);
	return ends.every((standing) => standing === "holds");
}

async function chatCopy(last: Turn, now: Turn, run: ChatFacts) {
	if (last.commit === now.commit) return [];
	if (await carriedOver(last, run)) {
		const { was, base } = run.start as NonNullable<ChatFacts["start"]>;
		return [
			`Your change now sits on a newer base: was \`${was}\`, now \`${base}\`. \`git diff ${was} ${base}\` shows what moved under it.`,
		];
	}
	const holds = (await run.lane.standing(last.commit)) === "holds";
	if (!holds && !run.reads)
		return [
			`Your last change is not laid in for you: the working copy is at \`${now.commit}\`.`,
		];
	return [
		`The working copy was at \`${last.commit}\`, now at \`${now.commit}\`. \`git diff ${last.commit} ${now.commit}\` shows what changed.`,
	];
}

/** The message of an agent an encore continues on an unchanged job: the operator's words, then only what they lack. */
export async function chatTurn(
	session: Session,
	now: Turn,
	run: ChatFacts,
): Promise<{ message: string; readOnly: Bind[] }> {
	const last = lastTurn(session);
	const { guidance, rejected } = run.asked;
	const { line, readOnly } = attachmentsSince(
		session,
		{ ...last, attachments: picked(last.attachments, run.own) },
		{ ...now, attachments: picked(now.attachments, run.own) },
	);
	const notes = [
		...(rejected === undefined ? [] : [rejection(rejected)]),
		...(line ? [`Attachments: ${line}.`] : []),
		...(await chatCopy(last, now, run)),
		...(last.reply === now.reply
			? []
			: [
					"Your last reply used another format. Use the one under `## Reply` in your instructions.",
				]),
	];
	const listed = ["Since your last turn:", ...notes.map((n) => `- ${n}`)];
	return {
		message: [
			...guidance,
			...(notes.length
				? [`---\n${(notes.length > 1 ? listed : notes).join("\n")}`]
				: []),
		].join("\n\n"),
		readOnly,
	};
}

/** One rename replaces the earlier turn, so a run cut short leaves that one in place. */
export function keepTurn(
	session: Session,
	turn: Turn,
	sources: Record<string, string>,
) {
	const copies = `${COPIES}${crypto.randomUUID()}`;
	mkdirSync(join(session.home, copies));
	for (const [name, src] of Object.entries(sources))
		cpSync(realpathSync(src), join(session.home, copies, name), {
			recursive: true,
			verbatimSymlinks: true,
		});
	const next = join(session.home, `${TURN_FILE}.next`);
	writeFileSync(next, JSON.stringify({ ...turn, copies } satisfies Kept));
	renameSync(next, join(session.home, TURN_FILE));
	for (const name of readdirSync(session.home))
		if (name.startsWith(COPIES) && name !== copies)
			rmSync(join(session.home, name), { recursive: true, force: true });
}
