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
import { attachmentPath } from "../profile/index";
import type { Bind } from "../sandbox/index";
import { previousPath } from "./frame";
import type { Session } from "./store";

/** Under a session's home: its last settled turn, which names the directory of its attachments' copies. */
const TURN_FILE = "turn.json";
/** The name prefix of a directory of one turn's attachment copies, under a session's home. */
const COPIES = "attachments-";

/** What one turn of a session was given. */
export type Turn = {
	task: string;
	/** The content digest of each attachment, by name. */
	attachments: Record<string, string>;
	/** The commit its working copy stood on. */
	commit: string;
	/** The digest of the frame's `## Reply` section. */
	reply: string;
};

const TEXT = { type: "string" } as const;
/** A kept turn, and the directory under the session's home holding its attachments' copies. */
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

const ajv = validator();

/** The SHA-256 of a file's bytes, a link's target, or a directory's sorted entries with their digests. */
function digestOf(path: string): string {
	const stats = lstatSync(path);
	if (stats.isSymbolicLink()) return sha256Hex(`link\0${readlinkSync(path)}`);
	if (!stats.isDirectory()) return sha256Hex(readFileSync(path));
	const entries = readdirSync(path)
		.sort()
		.map((name) => `${name}\0${digestOf(join(path, name))}\0`);
	return sha256Hex(`dir\0${entries.join("")}`);
}

/** The content digest of each attachment at its host path in `sources`, by name. */
export const digests = (sources: Record<string, string>) =>
	Object.fromEntries(
		Object.entries(sources).map(([name, src]) => [
			name,
			digestOf(realpathSync(src)),
		]),
	);

const turnFile = (session: Session) => join(session.home, TURN_FILE);

/** The last settled turn of `session`, or `undefined` when the store holds none or it is malformed. */
function keptTurn(session: Session): Kept | undefined {
	const file = turnFile(session);
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
	return violations(ajv, KEPT_SCHEMA, value, () => file).length
		? undefined
		: (value as Kept);
}

/** Whether `session` has a readable last settled turn to continue from. */
export const hasTurn = (session: Session) => keptTurn(session) !== undefined;

/**
 * The last settled turn of `session`.
 * @throws Error when the store holds none, or it is malformed.
 */
function lastTurn(session: Session): Kept {
	const kept = keptTurn(session);
	if (!kept)
		throw new Error(
			`session ${session.id} has no readable last turn at '${turnFile(session)}'. Perform the composition anew`,
		);
	return kept;
}

/** The attachments line, and the earlier copies a changed attachment binds under `previousPath`. */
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
	return { line: parts.join("; ") || "unchanged", readOnly };
}

/** What the host knows of this run alone: how its lane was opened, and whether its turn declares outputs. */
export type RunFacts = {
	/** Whether the lane was checked out anew from a commit, rather than an earlier working copy moved in place. */
	checkedOut: boolean;
	/** Whether the working copy's commit holds `commit`. */
	holds(commit: string): Promise<boolean>;
	/** The target commit the lane's chain was cut from. */
	base: string;
	/** Whether the turn declares outputs. */
	declaresOutputs: boolean;
};

function workingCopy(last: Turn, now: Turn, run: RunFacts, holdsLast: boolean) {
	if (last.commit === now.commit)
		return run.checkedOut
			? `\`${now.commit}\`, the commit your last turn ended on, checked out fresh: a file outside it, such as an ignored one, is gone`
			: "unchanged";
	const moved = `was \`${last.commit}\`, now \`${now.commit}\`${run.checkedOut ? " checked out fresh" : ""}`;
	const gone = run.checkedOut
		? ", and a file outside it, such as an ignored one, is gone"
		: "";
	if (!holdsLast)
		return `${moved}, on another history that does not hold your last commit; \`git diff ${run.base} ${now.commit}\` shows what changed${gone}`;
	return `${moved}; \`git diff ${last.commit} ${now.commit}\` shows what changed${gone}`;
}

/**
 * The user message of a turn that continues `session`, given `now`: what changed since its last settled turn, then
 * `task` as laid out, and `run`'s facts, and the earlier copies of its changed attachments to bind read-only.
 * @throws Error as `lastTurn` does.
 */
export async function continuation(
	session: Session,
	now: Turn,
	task: string,
	run: RunFacts,
): Promise<{ message: string; readOnly: Bind[] }> {
	const last = lastTurn(session);
	const holdsLast = await run.holds(last.commit);
	const attachments = attachmentsSince(session, last, now);
	const lines = [
		`- Task: ${last.task === now.task ? "unchanged" : "changed, the new text below"}.`,
		`- Attachments: ${attachments.line}.`,
		`- Working copy: ${workingCopy(last, now, run, holdsLast)}.`,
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

/**
 * Keeps `turn` as the last settled turn of `session`, with a copy of each attachment at its host path in `sources`. One
 * rename replaces the earlier turn, so a run cut short leaves that one in place.
 */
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
