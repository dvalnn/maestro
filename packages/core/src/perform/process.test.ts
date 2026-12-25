import { expect, test } from "bun:test";
import { ownIdentity, type ProcessSystem, presenceOf } from "./process";

const BOOT = "11111111-1111-4111-8111-111111111111";
const SELF = 7;
const PID = 42;
const ROW = {
	pid: PID,
	process: `boot=${BOOT} pidns=4026531836 pid=${PID} start=900`,
};
const statOf = (state: string, start: number) =>
	`${PID} (a) Z (b) ${state} ${"0 ".repeat(18)}${start} 0 0\n`;

type Given = {
	files?: Record<string, string>;
	pidns?: string;
	pids?: number[];
};

const system = ({ files, pidns = "pid:[4026531836]", pids = [] }: Given) => {
	const all: Record<string, string> = {
		"/proc/sys/kernel/random/boot_id": `${BOOT}\n`,
		"/proc/self/status": "Name:\tbun\nNSpid:\t7\nNSpgid:\t7\n",
		"/proc/self/stat": statOf("R", 55),
		...files,
	};
	const read = (path: string) => {
		const text = path === "/proc/self/ns/pid" ? pidns : all[path];
		if (!text) throw new Error(`ENOENT: ${path}`);
		return text;
	};
	return {
		pid: SELF,
		read,
		readLink: read,
		exists: (pid) => pids.includes(pid),
	} satisfies ProcessSystem;
};

const STAT = `/proc/${PID}/stat`;
const alive = { [STAT]: statOf("S", 900) };
const foreignProc = { "/proc/self/status": "NSpid:\t812\t7\n" };

test.each<[string, Given, ReturnType<typeof presenceOf>]>([
	["its start time matches", { files: alive }, "confirmed"],
	[
		"its pid has another start time",
		{ files: { [STAT]: statOf("S", 901) } },
		"gone",
	],
	["it is a zombie", { files: { [STAT]: statOf("Z", 900) } }, "gone"],
	["it is dead", { files: { [STAT]: statOf("X", 900) } }, "gone"],
	["no process has its pid", {}, "gone"],
	["/proc hides its pid", { pids: [PID] }, "unseen"],
	[
		"the machine restarted since",
		{ files: { ...alive, "/proc/sys/kernel/random/boot_id": "other" } },
		"gone",
	],
	["it is in another pid namespace", { pidns: "pid:[9]" }, "unseen"],
	[
		"the reader cannot learn its own boot",
		{ files: { "/proc/sys/kernel/random/boot_id": "" } },
		"unseen",
	],
	[
		"the reader cannot learn its own pid namespace",
		{ files: { "/proc/sys/kernel/random/boot_id": "other" }, pidns: "" },
		"unseen",
	],
	[
		"/proc is of another pid namespace and the pid exists",
		{ files: { ...foreignProc, [STAT]: statOf("S", 1) }, pids: [PID] },
		"unseen",
	],
	[
		"/proc is of another pid namespace and the pid does not exist",
		{ files: { ...foreignProc, ...alive } },
		"gone",
	],
	[
		"/proc gives no NSpid and the pid exists",
		{
			files: { "/proc/self/status": "Name:\tbun\n", [STAT]: statOf("S", 1) },
			pids: [PID],
		},
		"unseen",
	],
])("a recorded process where %s", (_, given, presence) => {
	expect(presenceOf(ROW, system(given))).toBe(presence);
});

test("a row names no process without an identity, or with one of another pid", () => {
	const reader = system({ files: alive });
	expect(presenceOf({ ...ROW, process: null }, reader)).toBe("unidentified");
	expect(presenceOf({ ...ROW, pid: 43 }, reader)).toBe("unidentified");
});

test("a process records its identity, or none where it cannot read all of it", () => {
	expect(ownIdentity(system({}))).toBe(
		`boot=${BOOT} pidns=4026531836 pid=7 start=55`,
	);
	expect(ownIdentity(system({ pidns: "" }))).toBeNull();
	for (const path of ["/proc/self/stat", "/proc/sys/kernel/random/boot_id"])
		expect(ownIdentity(system({ files: { [path]: "" } }))).toBeNull();
});
