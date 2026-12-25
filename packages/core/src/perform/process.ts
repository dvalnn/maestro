import { readFileSync, readlinkSync } from "node:fs";
import { isRecord } from "../shared";

/** What the operating system tells one process of itself and the others. */
export type ProcessSystem = {
	pid: number;
	/** @throws Error when the file cannot be read. */
	read(path: string): string;
	/** @throws Error when the link cannot be read. */
	readLink(path: string): string;
	exists(pid: number): boolean;
};

/**
 * What a reader can tell of the process a concert row names. `unidentified`: the row's text identifies none. `unseen`:
 * it may still live, but nothing here confirms it.
 */
export type Presence = "confirmed" | "gone" | "unseen" | "unidentified";

type Identity = { boot: string; pidns: string; pid: number; start: string };

const IDENTITY = /^boot=([0-9a-f-]+) pidns=(\d+) pid=(\d+) start=(\d+)$/;
const PID_NAMESPACE = /^pid:\[(\d+)\]$/;
// It lists the pid in each namespace from that of `/proc` down to the process, so one pid means they are the same.
const ONE_NSPID = /^NSpid:\s+\d+$/m;
// Fields of `/proc/<pid>/stat`, counted from the state, the first after the name.
const STATE = 0;
const START = 19;
const ENDED = new Set(["Z", "X"]);

/** Whether the process `pid` exists. One owned by another user exists too. */
export function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return isRecord(error) && error.code === "EPERM";
	}
}

const SYSTEM: ProcessSystem = {
	pid: process.pid,
	read: (path) => readFileSync(path, "utf8"),
	readLink: (path) => readlinkSync(path),
	exists: processExists,
};

function readable(read: () => string): string | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

const bootOf = (system: ProcessSystem) =>
	readable(() => system.read("/proc/sys/kernel/random/boot_id"))?.trim();

const pidnsOf = (system: ProcessSystem) =>
	PID_NAMESPACE.exec(
		readable(() => system.readLink("/proc/self/ns/pid")) ?? "",
	)?.[1];

const ownsProc = (system: ProcessSystem) =>
	ONE_NSPID.test(readable(() => system.read("/proc/self/status")) ?? "");

function statOf(system: ProcessSystem, process: number | "self") {
	const stat = readable(() => system.read(`/proc/${process}/stat`));
	if (stat === undefined) return undefined;
	// A process name can hold spaces and parentheses.
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return { state: fields[STATE] ?? "", start: fields[START] ?? "" };
}

/** The text that identifies this process in a concert row, `null` where it cannot read its own identity. */
export function ownIdentity(system = SYSTEM): string | null {
	const text = `boot=${bootOf(system)} pidns=${pidnsOf(system)} pid=${system.pid} start=${statOf(system, "self")?.start}`;
	return IDENTITY.test(text) ? text : null;
}

function identityIn(text: string | null): Identity | undefined {
	const [, boot, pidns, pid, start] = IDENTITY.exec(text ?? "") ?? [];
	return boot && pidns && pid && start
		? { boot, pidns, pid: Number(pid), start }
		: undefined;
}

export function presenceOf(
	row: { pid: number; process: string | null },
	system = SYSTEM,
): Presence {
	const identity = identityIn(row.process);
	if (identity?.pid !== row.pid) return "unidentified";
	const pidns = pidnsOf(system);
	const boot = bootOf(system);
	if (!pidns || !boot) return "unseen";
	if (identity.boot !== boot) return "gone";
	if (identity.pidns !== pidns) return "unseen";
	return seenAs(identity, system);
}

// For a process of the reader's own boot and pid namespace.
function seenAs({ pid, start }: Identity, system: ProcessSystem): Presence {
	const stat = ownsProc(system) ? statOf(system, pid) : undefined;
	// A `/proc` mounted with `hidepid` hides a process that exists.
	if (!stat) return system.exists(pid) ? "unseen" : "gone";
	return stat.start === start && !ENDED.has(stat.state) ? "confirmed" : "gone";
}

/** Whether a concert row's process counts as running: it was not found gone, or by its pid alone where nothing identifies it. */
export function mayLive(row: { pid: number; process: string | null }): boolean {
	const presence = presenceOf(row);
	return presence === "unidentified"
		? processExists(row.pid)
		: presence !== "gone";
}
