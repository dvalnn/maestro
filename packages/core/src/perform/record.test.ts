import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ConcertEvent,
	type Ir,
	type IrEdge,
	type IrNode,
	type NodeInstance,
	parseIr,
} from "@maestro/ir";
import { until } from "@maestro/transcript";
import { coreDefaults, layered, parseLayer } from "../config";
import type { Host } from "../host";
import { isTourSlug, TOUR_MAX_LENGTH, TOUR_SEGMENT } from "../index";
import { stagedRef } from "./artifacts";
import { perform } from "./perform";
import {
	CONCERT_FINISHED,
	type ConcertRecord,
	type ConcertResult,
	openRecord,
	openWriter,
	PROCESS_EXITED,
	type Records,
	RefusedRecord,
	Unkeepable,
	Unprunable,
	UnreadableConcert,
	Unrulable,
	unrulable,
} from "./record";

const OPENERS = 6;
// Longer than a process takes to start.
const OPEN_AT_MS = 1000;
// Well inside the record's busy timeout.
const HOLD_MS = 200;
const IR_FIXTURE = join(
	import.meta.dir,
	"../../../ir/fixtures/fanout-fanin-loop.json",
);
const A = { node: "a", expansion: "" };
const V4 = 4;
const CURRENT_VERSION = 17;
const V4_SCHEMA = `
CREATE TABLE concerts (
	id TEXT PRIMARY KEY,
	composition TEXT NOT NULL,
	pack TEXT NOT NULL,
	ir TEXT NOT NULL,
	pid INTEGER NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'rejected', 'failed')),
	started_at INTEGER NOT NULL,
	settled_at INTEGER,
	result_node TEXT,
	result_expansion TEXT,
	reason TEXT,
	workspace TEXT NOT NULL,
	tour TEXT,
	title TEXT,
	module_dir TEXT NOT NULL,
	file TEXT,
	profile TEXT,
	config TEXT
) STRICT;
CREATE TABLE instances (
	concert TEXT NOT NULL,
	node TEXT NOT NULL,
	expansion TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'skipped', 'rejected', 'failed')),
	reason TEXT,
	outputs TEXT,
	enrichment TEXT,
	started_at INTEGER,
	settled_at INTEGER,
	key TEXT,
	stale INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (concert, node, expansion)
) STRICT;
CREATE TABLE metrics (
	concert TEXT NOT NULL,
	node TEXT NOT NULL,
	expansion TEXT NOT NULL,
	name TEXT NOT NULL,
	value REAL NOT NULL,
	PRIMARY KEY (concert, node, expansion, name)
) STRICT;
CREATE TABLE earlier_metrics (
	concert TEXT NOT NULL,
	name TEXT NOT NULL,
	value REAL NOT NULL
) STRICT;
CREATE TABLE artifacts (
	concert TEXT NOT NULL,
	path TEXT NOT NULL,
	content_hash TEXT NOT NULL,
	node TEXT NOT NULL,
	expansion TEXT NOT NULL,
	PRIMARY KEY (concert, path)
) STRICT;
CREATE TABLE events (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	concert TEXT NOT NULL,
	node TEXT NOT NULL,
	expansion TEXT NOT NULL,
	at INTEGER NOT NULL,
	body TEXT NOT NULL
) STRICT;
CREATE INDEX events_by_concert ON events (concert, seq);
`;

let dir = "";
afterEach(() => {
	setSystemTime();
	return rm(dir, { recursive: true, force: true });
});

async function v4Store(path: string): Promise<void> {
	const db = new Database(path);
	db.exec(V4_SCHEMA);
	db.exec(
		`INSERT INTO concerts (id, composition, pack, ir, pid, status, started_at, settled_at, workspace, module_dir)
		VALUES ('c', 'fanout', 'pack', ?, 1, 'ok', 1, 2, '', '')`,
		[JSON.stringify(await fixtureIr())],
	);
	db.exec(`PRAGMA user_version = ${V4}`);
	db.close();
}

function columns(path: string): Record<string, unknown[]> {
	const db = new Database(path, { readonly: true });
	const tables = db
		.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
		)
		.all();
	const result = Object.fromEntries(
		tables.map(({ name }) => [
			name,
			db.query(`PRAGMA table_info(${name})`).all(),
		]),
	);
	db.close();
	return result;
}

const userVersion = (path: string) => {
	const db = new Database(path, { readonly: true });
	const version = db
		.query<{ user_version: number }, []>("PRAGMA user_version")
		.get()?.user_version;
	db.close();
	return version;
};

async function fixtureIr(file = IR_FIXTURE): Promise<Ir> {
	const parsed = parseIr(await Bun.file(file).json());
	if (!parsed.ok) throw new Error("the IR fixture does not parse");
	return parsed.ir;
}

// Returns the process's stderr when it fails, else ''.
async function inProcess(path: string, body: string, at = 0): Promise<string> {
	const script = join(dir, `${Bun.randomUUIDv7()}.ts`);
	const module = JSON.stringify(join(import.meta.dir, "record.ts"));
	await writeFile(
		script,
		`import { openWriter } from ${module};
		while (Date.now() < ${at});
		const record = openWriter(${JSON.stringify(path)});
		${body}`,
	);
	const child = Bun.spawn([process.execPath, script], { stderr: "pipe" });
	const [code, stderr] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
	]);
	return code === 0 ? "" : stderr;
}

test("a record store of another schema version is refused, and one of this version reopens", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	openRecord(path).close();
	openRecord(path).close();
	const refusalOf = (version: number) => {
		const db = new Database(path);
		db.exec(`PRAGMA user_version = ${version}`);
		db.close();
		try {
			openRecord(path).close();
		} catch (error) {
			if (error instanceof RefusedRecord) return error.message.split("\n");
			throw error;
		}
		return [];
	};
	const unnamed = (what = "", parts: string[]) =>
		[path, `version ${CURRENT_VERSION}`, ...parts].filter(
			(part) => !what.includes(part),
		);
	const [older, olderFix] = refusalOf(3);
	expect(unnamed(older, ["version 3"])).toEqual([]);
	expect(olderFix).toContain(`move '${path}' aside`);
	const [newer, newerFix] = refusalOf(CURRENT_VERSION + 1);
	expect(
		unnamed(newer, [`version ${CURRENT_VERSION + 1}`, "a newer maestro wrote"]),
	).toEqual([]);
	expect(newerFix).toBe("Upgrade maestro");
});

test("a version-4 record store opens upgraded, with its rows kept, and reopens unchanged", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const fresh = join(dir, "fresh.db");
	const path = join(dir, "record.db");
	openRecord(fresh).close();
	await v4Store(path);
	const record = openRecord(path);
	const found = record.find("c");
	expect(found).toMatchObject({ id: "c", status: "ok", keep: false });
	expect(found).not.toHaveProperty("limits");
	expect(found).not.toHaveProperty("presets");
	expect(found).not.toHaveProperty("diskUse");
	expect(found).not.toHaveProperty("snapshot");
	expect(found).not.toHaveProperty("facts");
	record.close();
	expect(userVersion(path)).toBe(CURRENT_VERSION);
	expect(columns(path)).toEqual(columns(fresh));
	expect(columns(path).concerts).toContainEqual(
		expect.objectContaining({ name: "facts", notnull: 0 }),
	);
	const upgraded = await Bun.file(path).bytes();
	openRecord(path).close();
	expect(await Bun.file(path).bytes()).toEqual(upgraded);
});

async function approvalStore(path: string, version: 11 | 12) {
	await v4Store(path);
	const db = new Database(path);
	db.exec(`
		ALTER TABLE instances ADD COLUMN inputs TEXT;
		ALTER TABLE concerts ADD COLUMN params TEXT;
		ALTER TABLE concerts ADD COLUMN encore_of TEXT;
		ALTER TABLE concerts ADD COLUMN fingerprint TEXT;
		ALTER TABLE concerts ADD COLUMN limits TEXT;
		ALTER TABLE concerts ADD COLUMN disk_use INTEGER;
		ALTER TABLE concerts ADD COLUMN snapshot TEXT;
		ALTER TABLE concerts ADD COLUMN facts TEXT;
		CREATE TABLE approvals (
			concert TEXT NOT NULL, node TEXT NOT NULL, expansion TEXT NOT NULL,
			key TEXT NOT NULL, prompt TEXT NOT NULL, inputs TEXT NOT NULL,
			ruling TEXT CHECK (ruling IN ('ok', 'rejected')), reason TEXT,
			asked_at INTEGER NOT NULL, ruled_at INTEGER,
			PRIMARY KEY (concert, node, expansion),
			CHECK ((ruling IS 'rejected') = (reason IS NOT NULL) AND (ruling IS NULL) = (ruled_at IS NULL))
		) STRICT;
		INSERT INTO approvals VALUES ('c', 'a', '', 'k', 'Publish?', '{"draft":"v1"}', NULL, NULL, 3, NULL);
		INSERT INTO instances (concert, node, expansion, status) VALUES ('c', 'a', '', 'running');
	`);
	db.exec(
		"UPDATE concerts SET status = 'running', settled_at = NULL, pid = ?",
		[process.pid],
	);
	if (version === 12) {
		db.exec(`
			ALTER TABLE concerts ADD COLUMN ir_zstd BLOB NOT NULL DEFAULT x'';
			ALTER TABLE concerts ADD COLUMN notes TEXT;
			ALTER TABLE concerts ADD COLUMN pruner INTEGER;
			ALTER TABLE concerts RENAME COLUMN profile TO presets;
			ALTER TABLE concerts DROP COLUMN ir;
			ALTER TABLE concerts DROP COLUMN fingerprint;
			ALTER TABLE instances DROP COLUMN key;
		`);
		const ir = await fixtureIr();
		db.exec("UPDATE concerts SET ir_zstd = ?", [
			Bun.zstdCompressSync(JSON.stringify(ir)),
		]);
	}
	db.exec(`PRAGMA user_version = ${version}`);
	db.close();
}

test("schema-11 and schema-12 records upgrade on first open with their pending approvals intact", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	for (const version of [11, 12] as const) {
		const path = join(dir, `record-${version}.db`);
		await approvalStore(path, version);
		const record = openRecord(path);
		try {
			expect(record.openApprovals("c")).toMatchObject([
				{
					concert: "c",
					node: "a",
					expansion: "",
					key: "k",
					prompt: "Publish?",
					inputs: { draft: "v1" },
					askedAt: 3,
				},
			]);
			expect(userVersion(path)).toBe(CURRENT_VERSION);
		} finally {
			record.close();
		}
	}
});

test("a schema-14 record upgrades with its concert and stored ruling intact", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	await approvalStore(path, 12);
	const db = new Database(path);
	db.exec(`
		ALTER TABLE approvals ADD COLUMN answer_type TEXT;
		ALTER TABLE approvals ADD COLUMN answer TEXT;
		ALTER TABLE concerts ADD COLUMN held_ms INTEGER DEFAULT 0;
		ALTER TABLE concerts ADD COLUMN stopped_ms INTEGER DEFAULT 0;
		ALTER TABLE concerts ADD COLUMN resumed_at INTEGER;
		ALTER TABLE concerts ADD COLUMN resumed_after INTEGER NOT NULL DEFAULT 0;
		CREATE INDEX events_by_change ON events (concert, seq)
			WHERE substr(body, 10, instr(substr(body, 10, 20), '"') - 1)
			IN ('running', 'awaiting', 'settled', 'reused');
		UPDATE approvals SET ruling = 'rejected', reason = 'Too soon', ruled_at = 4;
		PRAGMA user_version = 14;
	`);
	db.close();
	const reader = openRecord(path);
	try {
		expect(reader.find("c")).toMatchObject({ id: "c", status: "running" });
		const writer = openWriter(path);
		try {
			expect(writer.ruling("c", A)).toMatchObject({
				outcome: "rejected",
				reason: "Too soon",
			});
		} finally {
			writer.close();
		}
		expect(userVersion(path)).toBe(CURRENT_VERSION);
	} finally {
		reader.close();
	}
});

test("a store of this version made without the listing indexes gains them, and keeps its version", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	openRecord(path).close();
	const old = new Database(path);
	old.exec("DROP INDEX concerts_by_start; DROP INDEX concerts_by_status");
	old.close();
	openRecord(path).close();
	const db = new Database(path, { readonly: true });
	const plan = (sql: string) =>
		JSON.stringify(db.query(`EXPLAIN QUERY PLAN ${sql}`).all());
	expect(plan("SELECT id FROM concerts ORDER BY started_at, id")).toContain(
		"concerts_by_start",
	);
	expect(plan("SELECT * FROM concerts WHERE status = 'running'")).toContain(
		"concerts_by_status",
	);
	db.close();
	expect(userVersion(path)).toBe(CURRENT_VERSION);
});

test("a version-4 instance reads with no inputs, and a new one keeps the inputs it started with", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	await v4Store(path);
	const old = new Database(path);
	old.exec("UPDATE concerts SET status = 'running', settled_at = NULL");
	old.exec(
		"INSERT INTO instances (concert, node, expansion, status, started_at) VALUES ('c', 'a', '', 'running', 1)",
	);
	old.close();
	const writer = openWriter(path);
	writer.start("c", { node: "b", expansion: "" }, 2, { x: { path: "p" } });
	writer.start("c", { node: "d", expansion: "" }, 3);
	const [a, b, d] = openRecord(path).instances("c");
	expect(a).not.toHaveProperty("inputs");
	expect(b?.inputs).toEqual({ x: { path: "p" } });
	expect(d).not.toHaveProperty("inputs");
	writer.close();
});

test("the upgrade keeps each graph, preset, performer and enrichment, and an earlier attempt's enrichment stays in its event", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	await v4Store(path);
	const db = new Database(path);
	// `c` was performed with a preset in the oldest form, and a prune by process 7 died holding it.
	db.exec("UPDATE concerts SET profile = 'stub', pid = -7");
	db.exec(
		`INSERT INTO instances (concert, node, expansion, status, enrichment, settled_at)
		VALUES ('c', 'a', '', 'ok', '{"n":2}', 5)`,
	);
	for (const at of [3, 5])
		db.exec(
			"INSERT INTO events (concert, node, expansion, at, body) VALUES ('c', 'a', '', ?, ?)",
			[
				at,
				JSON.stringify({
					type: "settled",
					outcome: "ok",
					enrichment: { n: 2 },
				}),
			],
		);
	// SQLite's own JSON functions refuse to parse this one.
	const deep = `${"[".repeat(1100)}${"]".repeat(1100)}`;
	db.exec(
		"INSERT INTO events (concert, node, expansion, at, body) VALUES ('d', 'a', '', 6, ?)",
		[`{"type":"progress","event":{"kind":"tool","input":${deep}}}`],
	);
	db.exec(
		`INSERT INTO concerts SELECT 'd', composition, pack, ir, 9, status, 2, settled_at, result_node, result_expansion,
		reason, workspace, tour, title, module_dir, file, '["x","y"]', config FROM concerts`,
	);
	// A resume of a failed concert may still replace the row, so its event keeps its copy. `b` left no enrichment.
	db.exec(`INSERT INTO concerts SELECT 'f', composition, pack, ir, 9, 'failed', 3, settled_at, result_node,
		result_expansion, 'x', workspace, tour, title, module_dir, file, NULL, config FROM concerts WHERE id = 'c';
	INSERT INTO instances (concert, node, expansion, status, enrichment, settled_at)
		VALUES ('f', 'a', '', 'ok', '{"n":3}', 5), ('d', 'b', '', 'ok', NULL, 7);
	INSERT INTO events (concert, node, expansion, at, body)
		VALUES ('f', 'a', '', 5, '{"type":"settled","outcome":"ok","enrichment":{"n":3}}'),
		('d', 'b', '', 7, '{"type":"settled","outcome":"ok"}')`);
	db.close();
	const record = openRecord(path);
	const ir = await fixtureIr();
	expect(record.find("f")).toMatchObject({ status: "failed" });
	expect(record.find("c")).toMatchObject({ ir, presets: ["stub"], pid: 7 });
	expect(record.find("d")).toMatchObject({ ir, presets: ["x", "y"], pid: 9 });
	const settled = { ...A, type: "settled", outcome: "ok" };
	expect(record.events("c")).toEqual([
		{ ...settled, seq: 1, at: 3, enrichment: { n: 2 } },
		{ ...settled, seq: 2, at: 5, enrichment: { n: 2 } },
	] as ConcertEvent[]);
	record.close();
	const claimed = openRecord(path, { alive: () => true });
	await expect(claimed.pruning("c", async () => {})).rejects.toMatchObject({
		concert: { pid: 7 },
	});
	claimed.close();
	const upgraded = new Database(path, { readonly: true });
	expect(
		upgraded
			.query("SELECT body FROM events WHERE body LIKE '%settled%' ORDER BY seq")
			.values(),
	).toEqual([
		['{"type":"settled","outcome":"ok","enrichment":{"n":2}}'],
		['{"type":"settled","outcome":"ok"}'],
		['{"type":"settled","outcome":"ok","enrichment":{"n":3}}'],
		['{"type":"settled","outcome":"ok"}'],
	]);
	upgraded.close();
});

test("a failing upgrade step rolls back and leaves the store as it was", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	await v4Store(path);
	const db = new Database(path);
	db.exec("ALTER TABLE instances ADD COLUMN inputs TEXT");
	db.exec("PRAGMA user_version = 4");
	db.close();
	const before = columns(path);
	expect(() => openRecord(path)).toThrow();
	expect(userVersion(path)).toBe(V4);
	expect(columns(path)).toEqual(before);
});

test("several processes open one new, or one version-4, record store at once", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	for (const store of ["new.db", "v4.db"]) {
		const path = join(dir, store);
		if (store === "v4.db") await v4Store(path);
		const at = Date.now() + OPEN_AT_MS;
		const failures = await Promise.all(
			Array.from({ length: OPENERS }, () =>
				inProcess(path, "record.close();", at),
			),
		);
		expect(failures).toEqual(Array(OPENERS).fill(""));
		expect(userVersion(path)).toBe(CURRENT_VERSION);
	}
});

test("a write waits for another process's write to commit, though that write changes what it read", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	record.begin({ id: "c", ir: await fixtureIr(), startedAt: 1 });
	record.start("c", A, 2);
	const script = join(dir, "hold.ts");
	await writeFile(
		script,
		`import { Database } from "bun:sqlite";
		const db = new Database(${JSON.stringify(path)});
		db.exec("BEGIN IMMEDIATE");
		db.exec("UPDATE concerts SET title = 'held' WHERE id = 'c'");
		console.log("held");
		Bun.sleepSync(${HOLD_MS});
		db.exec("COMMIT");`,
	);
	const holder = Bun.spawn([process.execPath, script], { stdout: "pipe" });
	await holder.stdout.getReader().read();
	record.note("c", A, { type: "log", line: "x" }, 3);
	expect(await holder.exited).toBe(0);
	expect(
		openRecord(path)
			.events("c")
			.map((e) => e.type),
	).toEqual(["running", "log"]);
	record.close();
});

test("a reader settles a concert whose process exited failed, with its running instances, once", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const ir = await fixtureIr();
	const failure = await inProcess(
		path,
		`record.begin({ id: "gone", ir: ${JSON.stringify(ir)}, startedAt: 1 });
		record.start("gone", ${JSON.stringify(A)}, 2);`,
	);
	expect(failure).toBe("");
	const reader = openRecord(path);
	const events = () => reader.events("gone").map((e) => e.type);
	expect(reader.concerts({ status: "running" })).toEqual([]);
	expect(reader.find("gone")).toMatchObject({ status: "failed", ir });
	expect(reader.result("gone")).toEqual({
		outcome: "failed",
		reason: PROCESS_EXITED,
	});
	expect(reader.instances("gone")).toMatchObject([
		{ ...A, status: "failed", reason: PROCESS_EXITED },
	]);
	expect(events()).toEqual(["running", "settled"]);
	const other = openRecord(path);
	expect(await other.wait("gone")).toMatchObject({ status: "failed" });
	expect(events()).toEqual(["running", "settled"]);
	other.close();
	reader.close();
});

test("a reader settles a concert whose process is a zombie", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const script = join(dir, "concert.ts");
	await writeFile(
		script,
		`import { openWriter } from ${JSON.stringify(join(import.meta.dir, "record.ts"))};
		const writer = openWriter(${JSON.stringify(path)});
		writer.begin({ id: "c", ir: ${JSON.stringify(await fixtureIr())}, startedAt: 1 });
		writer.close();`,
	);
	const parent = Bun.spawn(
		[
			"python3",
			"-c",
			`import os, sys
pid = os.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
print(pid, flush=True)
sys.stdin.readline()
os.waitpid(pid, 0)
`,
			process.execPath,
			script,
		],
		{ stdin: "pipe", stdout: "pipe" },
	);
	const ready = parent.stdout.getReader();
	try {
		const { value } = await ready.read();
		const pid = Number(new TextDecoder().decode(value).trim());
		const stat = await Bun.file(`/proc/${pid}/stat`).text();
		expect(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]).toBe("Z");
		const reader = openRecord(path);
		try {
			expect(reader.find("c")?.status).toBe("failed");
		} finally {
			reader.close();
		}
	} finally {
		parent.stdin.end();
		await parent.exited;
	}
});

async function recordFromPreviousBoot() {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const writer = openWriter(path);
	const ir = await fixtureIr();
	writer.begin({ id: "c", ir, startedAt: 1 });
	writer.close();
	using db = new Database(path);
	if (
		db
			.query(
				"SELECT name FROM pragma_table_info('concerts') WHERE name = 'process'",
			)
			.get()
	) {
		const boot = (
			await Bun.file("/proc/sys/kernel/random/boot_id").text()
		).trim();
		const prior =
			boot === "11111111-1111-4111-8111-111111111111"
				? "22222222-2222-4222-8222-222222222222"
				: "11111111-1111-4111-8111-111111111111";
		db.exec(
			"UPDATE concerts SET process = replace(process, ?, ?) WHERE id = 'c'",
			[boot, prior],
		);
	}
	return { path, ir };
}

test("a read settles a concert from a previous boot even though its pid exists", async () => {
	const { path } = await recordFromPreviousBoot();
	const reader = openRecord(path);
	try {
		expect(reader.find("c")?.status).toBe("failed");
	} finally {
		reader.close();
	}
});

test("the check share counts a live concert but not one from a previous boot", async () => {
	const { path, ir } = await recordFromPreviousBoot();
	const writer = openWriter(path);
	try {
		writer.begin({ id: "current", ir, startedAt: 1 });
		expect(writer.runningConcerts()).toBe(1);
	} finally {
		writer.close();
	}
});

test("an attempt that lost its concert writes nothing to it, but still measures the concert it encores", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const old = openWriter(path);
	const newer = openWriter(path);
	const lost = openRecord(path, { alive: () => false });
	const use = { bytes: 7, failures: [] };
	try {
		const ir = await fixtureIr();
		newer.begin({ id: "first", ir, startedAt: 1 });
		newer.finish("first", { outcome: "failed", reason: "x" }, 2);
		old.begin({
			id: "c",
			ir,
			startedAt: 3,
			encore: { of: "first", guidance: [] },
		});
		old.start("c", A, 4);
		const refused = (reason: string) => {
			for (const write of [
				() => old.start("c", { node: "b", expansion: "" }, 5),
				() => old.reuse("c", A, 5),
				() => old.settle("c", A, { outcome: "ok", outputs: {} }, 5),
				() => old.ask("c", A, { key: "k", prompt: "?", inputs: {} }, 5),
				() => old.note("c", A, { type: "log", line: "late" }, 5),
				() => old.setFacts("c", {}),
				() => old.setNotes("c", () => ({ Lessons: 1 })),
				() => old.setDiskUse("c", use),
				() => old.finish("c", { outcome: "failed", reason: "late" }, 5),
			])
				expect(write).toThrow(reason);
			expect(old.performs("c")).toBe(false);
		};
		expect(lost.find("c")?.status).toBe("failed");
		refused("has settled");
		newer.resume({ id: "c", ir });
		newer.start("c", A, 6);
		refused("another attempt");
		expect(newer.performs("c")).toBe(true);
		old.setDiskUse("first", use);
		expect(lost.find("first")?.diskUse).toBe(7);
	} finally {
		old.close();
		newer.close();
		lost.close();
	}
});

test("two resumes in one millisecond are two attempts", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const [first, second] = [openWriter(path), openWriter(path)];
	const lost = openRecord(path, { alive: () => false });
	const clock = spyOn(Date, "now");
	try {
		const ir = await fixtureIr();
		first.begin({ id: "c", ir, startedAt: 1 });
		lost.find("c");
		clock.mockReturnValue(1_000);
		first.resume({ id: "c", ir });
		lost.find("c");
		clock.mockReturnValue(1_001).mockReturnValueOnce(1_000);
		second.resume({ id: "c", ir });
		expect(first.performs("c")).toBe(false);
		expect(second.performs("c")).toBe(true);
		second.start("c", A, 1_001);
		lost.find("c");
		first.resume({ id: "c", ir });
		expect(second.performs("c")).toBe(false);
		expect(first.performs("c")).toBe(true);
	} finally {
		clock.mockRestore();
		first.close();
		second.close();
		lost.close();
	}
});

test("a resumed concert holds no disk use or note counts until it settles again", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	const reader = openRecord(path);
	const ir = await fixtureIr();
	record.begin({ id: "c", ir, startedAt: 1 });
	record.setDiskUse("c", { bytes: 100, failures: [] });
	record.setNotes("c", () => ({ Lessons: 1 }));
	record.finish("c", { outcome: "failed", reason: "x" }, 2);
	expect(reader.find("c")).toMatchObject({
		diskUse: 100,
		notes: { Lessons: 1 },
	});
	record.resume({ id: "c", ir });
	expect(reader.find("c")).not.toHaveProperty("diskUse");
	expect(reader.find("c")).not.toHaveProperty("notes");
	record.close();
	reader.close();
});

test("finishing a concert settles its running instances, and a settled instance or concert takes no more writes", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	const reader = openRecord(path);
	record.begin({ id: "c", ir: await fixtureIr(), startedAt: 1 });
	record.start("c", A, 2);
	record.settle("c", A, { outcome: "ok", outputs: {} }, 3);
	const b = { node: "b", expansion: "" };
	record.start("c", b, 3);
	const late = "'a' of concert 'c' is ok, so it takes no such write";
	expect(() =>
		record.settle("c", A, { outcome: "failed", reason: "late" }, 4),
	).toThrow(late);
	expect(() => record.note("c", A, { type: "log", line: "late" }, 4)).toThrow(
		late,
	);
	record.finish("c", { outcome: "failed", reason: "broke" }, 5);
	expect(reader.instances("c")).toMatchObject([
		{ ...A, status: "ok" },
		{ ...b, status: "failed", reason: CONCERT_FINISHED, settledAt: 5 },
	]);
	expect(() => record.start("c", { node: "z", expansion: "" }, 6)).toThrow(
		"'c'",
	);
	expect(reader.events("c").map((e) => e.type)).toEqual([
		"running",
		"settled",
		"running",
		"settled",
	]);
	record.close();
	reader.close();
});

test("a concert keeps its origin, tour, title, presets and config, NULL when not given, and concerts filter by them, newest first, up to a limit", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	const reader = openRecord(path);
	const ir = await fixtureIr();
	const origin = {
		workspace: "w",
		moduleDir: "/m",
		file: "f.ts",
		tour: "t1",
		title: "T",
		presets: ["stub", "risky"],
		config: ["a=1", "b=!delete"],
	};
	record.begin({ id: "a", ir, startedAt: 1, ...origin });
	record.begin({ id: "b", ir, startedAt: 2 });
	record.begin({ id: "c", ir, startedAt: 3, workspace: "w", moduleDir: "/m" });
	expect(reader.find("a")).toMatchObject(origin);
	expect(reader.find("b")).toMatchObject({ workspace: "", moduleDir: "" });
	expect(reader.find("b")).not.toHaveProperty("tour");
	expect(reader.find("b")).not.toHaveProperty("file");
	const db = new Database(path, { readonly: true });
	expect(
		db.query("SELECT presets, config FROM concerts WHERE id = 'b'").get(),
	).toEqual({ presets: null, config: null });
	db.close();
	expect(reader.find("z")).toBeUndefined();
	const ids = (filter?: Parameters<typeof reader.concerts>[0]) =>
		reader.concerts(filter).map((c) => c.id);
	expect(ids()).toEqual(["c", "b", "a"]);
	expect(ids({ workspace: "w" })).toEqual(["c", "a"]);
	expect(ids({ limit: 2 })).toEqual(["c", "b"]);
	reader.setTour("c", "t1");
	expect(ids({ tour: "t1" })).toEqual(["c", "a"]);
	reader.setTour("a", undefined);
	expect(ids({ tour: "t1", workspace: "w" })).toEqual(["c"]);
	expect(reader.find("a")).not.toHaveProperty("tour");
	reader.setTour("a", "epic");
	reader.setTour("b", "epic.story.task");
	reader.setTour("c", "epic-x");
	expect(ids({ tour: "epic" })).toEqual(["b", "a"]);
	expect(ids({ tour: "epic.story" })).toEqual(["b"]);
	expect(ids({ tour: "epic-x" })).toEqual(["c"]);
	expect(ids({ tour: "epi" })).toEqual([]);
	expect(() => reader.setTour("z", "t1")).toThrow("no concert 'z'");
	record.close();
	reader.close();
});

test("removing an encore deletes its request in the same write", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const writer = openWriter(path);
	const reader = openRecord(path);
	const db = new Database(path);
	const ir = await fixtureIr();
	const encore = { of: "first", guidance: ["Shorter"] };
	writer.begin({ id: "first", ir, startedAt: 1 });
	writer.finish("first", { outcome: "failed", reason: "x" }, 2);
	writer.begin({ id: "again", ir, startedAt: 3, encore });
	writer.finish("again", { outcome: "failed", reason: "x" }, 4);
	db.exec(
		"CREATE TRIGGER held BEFORE DELETE ON concerts BEGIN SELECT RAISE(ABORT, 'held'); END",
	);
	expect(() => reader.remove("again")).toThrow("held");
	expect(reader.encore("again")).toEqual(encore);
	db.exec("DROP TRIGGER held");
	reader.remove("again");
	expect(db.query("SELECT concert FROM encores").all()).toEqual([]);
	db.close();
	writer.close();
	reader.close();
});

test("removing a concert deletes its rows, and a running concert is refused", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	const reader = openRecord(path);
	const ir = await fixtureIr();
	record.begin({ id: "gone", ir, startedAt: 1 });
	record.begin({ id: "kept", ir, startedAt: 2 });
	for (const id of ["gone", "kept"]) {
		record.start(id, A, 3);
		record.ask(id, A, { key: "k", prompt: "Go?", inputs: {} }, 3);
		record.settle(
			id,
			A,
			{ outcome: "ok", outputs: {}, metrics: { tokens: 1 } },
			4,
		);
	}
	expect(() => reader.remove("gone")).toThrow("gone");
	record.finish("gone", { outcome: "failed", reason: "x" }, 5);
	reader.remove("gone");
	expect(reader.find("gone")).toBeUndefined();
	const db = new Database(path);
	const rows = (table: string, concert: string) =>
		db.query(`SELECT 1 FROM ${table} WHERE concert = ?`).all(concert).length;
	for (const table of ["instances", "metrics", "events", "approvals"]) {
		expect([rows(table, "gone"), rows(table, "kept")]).toEqual([
			0,
			1 + (table === "events" ? 2 : 0),
		]);
	}
	db.close();
	record.close();
	reader.close();
});

test("a prune refuses a resume and another prune of its concert, lets other writes through, and changes no status", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const writer = openWriter(path);
	const reader = openRecord(path);
	const ir = await fixtureIr();
	const body = () => Promise.resolve("done");
	writer.begin({ id: "c", ir, startedAt: 1 });
	await expect(reader.pruning("c", body)).rejects.toBeInstanceOf(Unprunable);
	writer.finish("c", { outcome: "failed", reason: "x" }, 2);
	const settled = reader.find("c");
	const during = await reader.pruning("c", async (row) => {
		expect(row).toEqual(settled as ConcertRecord);
		expect(reader.find("c")).toEqual(row);
		expect(() => writer.resume({ id: "c", ir })).toThrow("c");
		await expect(reader.pruning("c", body)).rejects.toMatchObject({
			concert: { id: "c", status: "failed", pid: process.pid },
		});
		const other = new Database(path);
		other.exec("BEGIN IMMEDIATE");
		other.close();
		return "done";
	});
	expect(during).toBe("done");
	const failing = () => Promise.reject(new Error("boom"));
	await expect(reader.pruning("c", failing)).rejects.toThrow("boom");
	expect(writer.resume({ id: "c", ir }).concert.status).toBe("running");
	expect(await reader.pruning("none", body)).toBeUndefined();
	reader.close();
	writer.close();
});

test("a concert whose prune died keeps its status, and can be pruned or resumed", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const ir = await fixtureIr();
	const writer = openWriter(path);
	const reader = openRecord(path);
	const died = async (id: string, result: ConcertResult) => {
		writer.begin({ id, ir, startedAt: 1 });
		writer.finish(id, result, 2);
		const failure = await inProcess(
			path,
			`const { openRecord } = await import(${JSON.stringify(join(import.meta.dir, "record.ts"))});
			await openRecord(${JSON.stringify(path)}).pruning("${id}", async () => process.exit(0));`,
		);
		expect(failure).toBe("");
		expect(reader.find(id)?.status).toBe(result.outcome);
	};
	await died("a", { ...A, outcome: "ok", outputs: {} });
	await reader.pruning("a", async () => reader.remove("a"));
	expect(reader.find("a")).toBeUndefined();
	await died("b", { outcome: "failed", reason: "x" });
	await reader.pruning("b", async () => {});
	await died("d", { outcome: "failed", reason: "x" });
	expect(writer.resume({ id: "d", ir }).concert.status).toBe("running");
	writer.finish("d", { outcome: "failed", reason: "x" }, 3);
	// The dead prune's claim went with the resume, so another process under its pid holds nothing.
	const reused = openRecord(path, { alive: () => true });
	await reused.pruning("d", async () => {});
	reused.close();
	expect(writer.resume({ id: "b", ir }).concert.status).toBe("running");
	reader.close();
	writer.close();
});

test("a ruling is refused, naming the instance, once it is no longer held, and a resume drops the request before the approval asks again", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	const reader = openRecord(path);
	const ir = await fixtureIr();
	const hold = { node: "topics/draft", expansion: "[a]" };
	const asked = { key: "k", prompt: "Go?", inputs: { v: 1 } };
	const request = { concert: "c", ...hold, key: "k" };
	record.begin({ id: "c", ir, startedAt: 1 });
	record.start("c", hold, 2);
	record.ask("c", hold, asked, 3);
	record.settle("c", hold, { outcome: "failed", reason: "halted" }, 4);
	const refused = thrown(() => reader.rule(request, { outcome: "ok" }));
	expect(refused).toBeInstanceOf(Unrulable);
	expect(refused).toMatchObject({
		concert: { id: "c", status: "running" },
		message: expect.stringContaining("topics[a]/draft"),
	});
	record.finish("c", { outcome: "failed", reason: "x" }, 5);
	record.resume({ id: "c", ir });
	record.start("c", hold, 6);
	expect(reader.openApprovals()).toEqual([]);
	expect(() => reader.rule(request, { outcome: "ok" })).toThrow(
		"topics[a]/draft",
	);
	record.ask("c", hold, asked, 7);
	expect(reader.openApprovals()).toEqual([
		{ ...request, prompt: "Go?", inputs: { v: 1 }, askedAt: 7 },
	]);
	record.close();
	reader.close();
});

async function approvalIr(): Promise<Ir> {
	const ir = await fixtureIr(
		join(import.meta.dir, "../../../ir/fixtures/minimal.json"),
	);
	return {
		...ir,
		nodes: [{ id: "hold", kind: "approval", prompt: "Go?" }],
		result: { node: "hold" },
	};
}

test("a ruling is refused after an ok concert or while its prune has it", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	const reader = openRecord(path);
	const ir = await approvalIr();
	const hold = { node: "hold", expansion: "" };
	for (const [id, outcome] of [
		["done", "ok"],
		["broke", "failed"],
	] as const) {
		record.begin({ id, ir, startedAt: 1 });
		record.start(id, hold, 2);
		record.ask(id, hold, { key: "k", prompt: "Go?", inputs: {} }, 3);
		expect(unrulable(reader.find(id) ?? never())).toBeUndefined();
		const ending =
			outcome === "ok"
				? ({ outcome, outputs: {} } as const)
				: ({ outcome, reason: "x" } as const);
		if (outcome === "ok") record.settle(id, hold, ending, 4);
		record.finish(id, { ...hold, ...ending }, 5);
	}
	const done = {
		concert: { id: "done", status: "ok" },
		message: expect.stringContaining("'done'"),
	};
	expect(unrulable(reader.find("done") ?? never())).toMatchObject(done);
	const rule = (concert: string) =>
		reader.rule({ concert, ...hold, key: "k" }, { outcome: "ok" });
	const refused = thrown(() => rule("done"));
	expect(refused).toBeInstanceOf(Unrulable);
	expect(refused).toMatchObject(done);
	await reader.pruning("broke", async () => {
		expect(() => rule("broke")).toThrow();
	});
	expect(() => rule("broke")).not.toThrow();
	record.close();
	reader.close();
});

const thrown = (act: () => void): unknown => {
	try {
		act();
	} catch (error) {
		return error;
	}
};

const never = (): never => {
	throw new Error("no such concert");
};

test("a running concert is settled when the alive check says its process is gone", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	record.begin({ id: "c", ir: await fixtureIr(), startedAt: 1 });
	const reader = openRecord(path, { alive: () => false });
	expect(reader.find("c")).toMatchObject({ status: "failed" });
	expect(reader.result("c")).toEqual({
		outcome: "failed",
		reason: PROCESS_EXITED,
	});
	reader.close();
	record.close();
});

test("a reader that found a concert's process gone leaves it running when a resume took it over meanwhile", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const ir = await fixtureIr();
	expect(
		await inProcess(
			path,
			`record.begin({ id: "c", ir: ${JSON.stringify(ir)}, startedAt: 1 });`,
		),
	).toBe("");
	const writer = openWriter(path);
	const reader = openRecord(path, {
		alive: (pid) => {
			if (pid === process.pid) return true;
			writer.resume({ id: "c", ir });
			writer.start("c", A, 2);
			return false;
		},
	});
	expect(reader.find("c")).toMatchObject({
		status: "running",
		pid: process.pid,
	});
	expect(reader.instances("c")).toMatchObject([{ ...A, status: "running" }]);
	reader.close();
	writer.close();
});

test("a stale liveness read does not settle a resume with the same pid", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const ir = await fixtureIr();
	const first = openWriter(path);
	const next = openWriter(path);
	const lost = openRecord(path, { alive: () => false });
	const reader = openRecord(path, {
		alive: () => {
			lost.find("c");
			next.resume({ id: "c", ir });
			return false;
		},
	});
	try {
		first.begin({ id: "c", ir, startedAt: 1 });
		expect(reader.find("c")?.status).toBe("running");
	} finally {
		reader.close();
		lost.close();
		next.close();
		first.close();
	}
});

test("open approvals include the request whose process died while it held", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	const hold = { node: "hold", expansion: "" };
	record.begin({ id: "c", ir: await approvalIr(), startedAt: 1 });
	record.start("c", hold, 2);
	record.ask("c", hold, { key: "k", prompt: "Go?", inputs: {} }, 3);
	const reader = openRecord(path, { alive: () => false });
	expect(reader.openApprovals()).toMatchObject([
		{ concert: "c", ...hold, prompt: "Go?", askedAt: 3 },
	]);
	reader.close();
	record.close();
});

function editedApproval(change: string, ir: Ir, withoutApproval: Ir): Ir {
	if (change === "removal") return withoutApproval;
	if (change === "edge") return { ...ir, edges: [] };
	if (change !== "prompt") return ir;
	const nodes = ir.nodes.map((node) =>
		node.kind === "approval" ? { ...node, prompt: "Go now?" } : node,
	);
	return { ...ir, nodes };
}

test.each([
	"source",
	"approval",
	"removal",
	"prompt",
	"edge",
	"used rejection",
	"a source an older resume left stale",
])(
	"starting a resume drops the ruling for %s before starting a step",
	async (change) => {
		const { path, options } = await factsFixture({ environment: () => ({}) });
		const hold = { node: "hold", expansion: "" };
		const draft = { node: "greet", expansion: "" };
		const approval = {
			id: hold.node,
			kind: "approval",
			prompt: "Go?",
			in: { text: { type: "string" } },
		} as const;
		const ir: Ir = {
			...options.ir,
			nodes: [...options.ir.nodes, approval],
			edges: [
				{
					kind: "data",
					from: { node: draft.node, port: "text" },
					to: { node: hold.node, port: "text" },
				},
			],
			result: { node: hold.node },
		};
		const next = editedApproval(change, ir, options.ir);
		const node =
			change === "source"
				? draft.node
				: change === "approval"
					? hold.node
					: undefined;
		const writer = openWriter(path);
		const reader = openRecord(path);
		const ruling = { outcome: "rejected", reason: "not ready" } as const;
		try {
			writer.begin({ id: "c", ir, startedAt: 1 });
			writer.start("c", draft, 2);
			writer.settle(
				"c",
				draft,
				{ outcome: "ok", outputs: { text: "hello" } },
				3,
			);
			writer.start("c", hold, 4);
			writer.ask(
				"c",
				hold,
				{ key: "k", prompt: "Go?", inputs: { text: "hello" } },
				5,
			);
			reader.rule({ concert: "c", ...hold, key: "k" }, ruling);
			if (change === "used rejection") writer.settle("c", hold, ruling, 6);
			const result =
				change === "used rejection"
					? { ...hold, ...ruling }
					: ({ outcome: "failed", reason: "interrupted" } as const);
			writer.finish("c", result, 7);
			if (change === "a source an older resume left stale") {
				// An older maestro kept the ruling when such a resume was cut short.
				using legacy = new Database(path);
				legacy.exec("UPDATE instances SET stale = 1");
			}
			writer.resume({
				id: "c",
				ir: next,
				from: node ? { node, keys: [] } : undefined,
			});
			expect(writer.ruling("c", hold)).toBeUndefined();
		} finally {
			reader.close();
			writer.close();
		}
	},
);

test.each(["scope restart", "edited list items", "an edited group edge"])(
	"starting a resume drops a grouped approval's ruling after %s",
	async (change) => {
		dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
		const path = join(dir, "record.db");
		const base = await fixtureIr(
			join(import.meta.dir, "../../../ir/fixtures/approval.json"),
		);
		const items = (parts: string[]): Ir => ({
			...base,
			nodes: base.nodes.map((node) =>
				node.kind === "parMap" ? { ...node, literals: { items: parts } } : node,
			),
			edges: base.edges.filter((edge) => edge.from.node !== "plan"),
		});
		const ir = items(["a", "b"]);
		const after: IrEdge = {
			kind: "control",
			from: { node: "plan" },
			to: { node: "each" },
		};
		const next =
			change === "edited list items"
				? items(["a", "c"])
				: change === "an edited group edge"
					? { ...ir, edges: [...ir.edges, after] }
					: ir;
		const from =
			change === "scope restart" ? { node: "each", keys: [] } : undefined;
		const hold = { node: "each/approve", expansion: "[0]" };
		const source = { node: "each/greet", expansion: "[0]" };
		const writer = openWriter(path);
		const reader = openRecord(path);
		try {
			writer.begin({ id: "c", ir, startedAt: 1 });
			writer.start("c", source, 2);
			writer.settle(
				"c",
				source,
				{ outcome: "ok", outputs: { text: "hello" } },
				3,
			);
			writer.start("c", hold, 4);
			writer.ask(
				"c",
				hold,
				{
					key: "k",
					prompt: "Publish this greeting?",
					inputs: { text: "hello" },
				},
				5,
			);
			reader.rule({ concert: "c", ...hold, key: "k" }, { outcome: "ok" });
			writer.settle(
				"c",
				{ node: "plan", expansion: "" },
				{ outcome: "ok", outputs: { parts: [] } },
				6,
			);
			writer.finish("c", { outcome: "failed", reason: "stopped" }, 7);
			writer.resume({ id: "c", ir: next, from });
			expect(writer.ruling("c", hold)).toBeUndefined();
		} finally {
			reader.close();
			writer.close();
		}
	},
);

function lastResume(change: string, kept: boolean, ir: Ir) {
	if (kept) return {};
	if (!change.includes("an edit reached"))
		return { from: { node: "each/greet", keys: [] } };
	const nodes = ir.nodes.map((node) =>
		node.id === "each/greet" ? { ...node, literals: { when: true } } : node,
	);
	return { ir: { ...ir, nodes } };
}

// Each part of `each` settles, then the approval that reads the list asks. The first attempt stops before it asks, or
// where the resume is cut, after it.
test.each([
	{
		change: "an item, performed again after a cut resume",
		does: "drops",
	},
	{
		change: "a list item that an edit removed before the approval asked",
		does: "keeps",
	},
	{ change: "a skipped item that a cut resume settled again", does: "keeps" },
	{
		change:
			"a skipped item that a cut resume settled again and an edit reached",
		does: "drops",
	},
	{
		change: "an item kept from the attempt before it asked, performed again",
		does: "drops",
	},
])(
	"starting a resume $does the ruling of an approval that read $change",
	async ({ change, does }) => {
		const kept = does === "keeps";
		dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
		const path = join(dir, "record.db");
		const base = await fixtureIr(
			join(import.meta.dir, "../../../ir/fixtures/approval.json"),
		);
		const over = (parts: string[]): Ir => ({
			...base,
			nodes: [
				...base.nodes.flatMap((node): IrNode[] => {
					if (node.kind === "parMap")
						return [{ ...node, literals: { items: parts } }];
					return node.id === "each/greet" ? [node] : [];
				}),
				{ id: "hold", kind: "approval", prompt: "Go?" },
			],
			edges: [
				...base.edges.filter(
					(edge) => edge.to.node === "each/greet" && edge.from.node === "each",
				),
				{ kind: "control", from: { node: "each" }, to: { node: "hold" } },
			],
			result: { node: "hold" },
		});
		const hold = { node: "hold", expansion: "" };
		const [first, second] = ["[0]", "[1]"].map((expansion) => ({
			node: "each/greet",
			expansion,
		})) as [NodeInstance, NodeInstance];
		const ok = { outcome: "ok", outputs: { text: "hi" } } as const;
		const skipped = {
			outcome: "skipped",
			reason: "not wanted",
			skip: "guard",
		} as const;
		const stopped = { outcome: "failed", reason: "stopped" } as const;
		const list = { node: "each", expansion: "" };
		const writer = openWriter(path);
		const reader = openRecord(path);
		const ask = () => {
			writer.start("c", hold, 4);
			writer.ask("c", hold, { key: "k", prompt: "Go?", inputs: {} }, 5);
			reader.rule({ concert: "c", ...hold, key: "k" }, { outcome: "ok" });
		};
		const ir = over(["a", "b"]);
		const edited = change.includes("removed") ? over(["a"]) : ir;
		const cut = change.includes("cut");
		try {
			writer.begin({ id: "c", ir, startedAt: 1 });
			writer.start("c", list, 2);
			writer.settle("c", first, ok, 3);
			writer.settle("c", second, cut ? skipped : ok, 3);
			if (cut) ask();
			writer.finish("c", stopped, 6);
			writer.resume({ id: "c", ir: edited });
			writer.start("c", list, 7);
			if (edited === ir) writer.reuse("c", first, 8);
			else writer.settle("c", first, ok, 8);
			if (cut) writer.settle("c", second, skipped, 8);
			else ask();
			writer.finish("c", stopped, 9);
			writer.resume({ id: "c", ir: edited, ...lastResume(change, kept, ir) });
			expect(writer.ruling("c", hold)?.outcome).toBe(kept ? "ok" : undefined);
		} finally {
			reader.close();
			writer.close();
		}
	},
);

test.each(["another key", "no ruling"])(
	"a resume asks anew for a request with %s",
	async (previous) => {
		const { path, options } = await factsFixture({ environment: () => ({}) });
		const ir = await approvalIr();
		const hold = { node: "hold", expansion: "" };
		const writer = openWriter(path);
		const reader = openRecord(path);
		const request = { key: "0".repeat(64), prompt: "Go?", inputs: {} };
		writer.begin({ id: "c", ir, startedAt: 1 });
		writer.start("c", hold, 2);
		writer.ask("c", hold, request, 3);
		if (previous === "another key") {
			reader.rule(
				{ concert: "c", ...hold, key: request.key },
				{ outcome: "rejected", reason: "old ruling" },
			);
		}
		writer.finish("c", { outcome: "failed", reason: "stopped" }, 4);
		writer.close();
		const resumed = await perform({ ...options, ir, resume: "c" });
		try {
			expect(await reader.wait("c", 1000, { atHold: true })).toMatchObject([
				{ ...hold, prompt: "Go?" },
			]);
			expect(
				reader.events("c").filter((event) => event.type === "awaiting"),
			).toHaveLength(2);
		} finally {
			await resumed.cancel();
			await resumed.done;
			reader.close();
		}
	},
);

test("an older request closes and asks afresh if its source settled after it, even at the same time", async () => {
	const { path, options } = await factsFixture({ environment: () => ({}) });
	const base = await approvalIr();
	const hold = { node: "hold", expansion: "" };
	const source = { node: "greet", expansion: "" };
	const ir: Ir = {
		...base,
		nodes: [
			...options.ir.nodes,
			{
				id: "hold",
				kind: "approval",
				prompt: "Go?",
				in: { text: { type: "string" } },
			},
		],
		edges: [
			{
				kind: "data",
				from: { node: source.node, port: "text" },
				to: { node: hold.node, port: "text" },
			},
		],
	};
	const writer = openWriter(path);
	const reader = openRecord(path);
	const clean = await perform({ ...options, ir });
	let key: string;
	try {
		const held = await reader.wait(clean.id, 1000, { atHold: true });
		const request = Array.isArray(held) ? held[0] : undefined;
		if (!request) throw new Error("the clean attempt did not hold");
		key = request.key;
	} finally {
		await clean.cancel();
		await clean.done;
	}
	try {
		writer.begin({ id: "c", ir, startedAt: 1 });
		writer.start("c", source, 2);
		writer.start("c", hold, 2);
		writer.ask("c", hold, { key, prompt: "Go?", inputs: { text: "hello" } }, 2);
		writer.settle(
			"c",
			source,
			{ outcome: "ok", outputs: { text: "hello" } },
			2,
		);
		writer.finish("c", { outcome: "failed", reason: "stopped" }, 2);
		expect(reader.openApprovals("c")).toEqual([]);
		expect(() =>
			reader.rule({ concert: "c", ...hold, key }, { outcome: "ok" }),
		).toThrow(Unrulable);

		// An older writer could leave a ruling beside a later settlement of its source.
		using legacy = new Database(path);
		legacy.exec(
			"UPDATE approvals SET ruling = 'ok', ruled_at = 2 WHERE concert = 'c'",
		);
		const resumed = await perform({ ...options, ir, resume: "c" });
		try {
			expect(await reader.wait("c", 1000, { atHold: true })).toMatchObject([
				{ ...hold, prompt: "Go?" },
			]);
			expect(
				reader.events("c").filter((event) => event.type === "awaiting"),
			).toHaveLength(2);
		} finally {
			await resumed.cancel();
			await resumed.done;
		}
	} finally {
		reader.close();
		writer.close();
	}
});

test("an encore is refused while any concert in its encore chain is live, and allowed once the chain settles", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	const reader = openRecord(path);
	const ir = await fixtureIr();
	const done = { ...A, outcome: "ok" as const, outputs: {} };
	const fix = "Wait for it to settle, or kill it, then perform its encore";
	const refusal = (id: string, of: string) =>
		`concert '${id}' in the encore chain of '${of}' is still running in process ${process.pid}\n${fix}`;
	record.begin({ id: "x", ir, startedAt: 1 });
	record.finish("x", done, 2);
	record.begin({
		id: "e1",
		ir,
		startedAt: 3,
		encore: { of: "x", guidance: [] },
	});
	expect(() =>
		record.begin({
			id: "e2",
			ir,
			startedAt: 4,
			encore: { of: "x", guidance: [] },
		}),
	).toThrow(refusal("e1", "x"));
	record.finish("e1", done, 5);
	record.begin({
		id: "e2",
		ir,
		startedAt: 6,
		encore: { of: "x", guidance: [] },
	});
	expect(() =>
		record.begin({
			id: "e3",
			ir,
			startedAt: 7,
			encore: { of: "e1", guidance: [] },
		}),
	).toThrow(refusal("e2", "e1"));
	record.finish("e2", done, 8);
	record.begin({
		id: "e3",
		ir,
		startedAt: 9,
		encore: { of: "e1", guidance: [] },
	});
	record.finish("e3", done, 10);
	reader.remove("x");
	record.begin({
		id: "e4",
		ir,
		startedAt: 11,
		encore: { of: "e1", guidance: [] },
	});
	expect(() =>
		record.begin({
			id: "e5",
			ir,
			startedAt: 12,
			encore: { of: "e1", guidance: [] },
		}),
	).toThrow(refusal("e4", "e1"));
	reader.close();
	record.close();
});

test("a prune's claim on any concert in the source chain refuses an encore without recording it", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const writer = openWriter(path);
	const reader = openRecord(path);
	try {
		const ir = await fixtureIr();
		const done = { ...A, outcome: "ok" as const, outputs: {} };
		writer.begin({ id: "base", ir, startedAt: 1 });
		writer.finish("base", done, 2);
		writer.begin({
			id: "source",
			ir,
			startedAt: 3,
			encore: { of: "base", guidance: [] },
		});
		writer.finish("source", done, 4);
		const encore = {
			id: "encore",
			ir,
			startedAt: 5,
			encore: { of: "source", guidance: [] },
		};
		for (const claimed of ["source", "base"]) {
			await reader.pruning(claimed, async () => {
				expect(() => writer.begin(encore)).toThrow();
				expect(reader.find(encore.id)).toBeUndefined();
			});
		}
		writer.begin(encore);
		expect(reader.find(encore.id)).toBeDefined();
	} finally {
		reader.close();
		writer.close();
	}
});

test("a retention rule's claim spares what the rule must leave whole", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const writer = openWriter(path);
	const reader = openRecord(path);
	try {
		const ir = await approvalIr();
		const hold = { node: "hold", expansion: "" };
		const failed = { ...hold, outcome: "failed" as const, reason: "x" };
		const hour = 3_600_000;
		const old = Date.now() - 25 * hour;
		const settles = (id: string, at = old, of?: string) => {
			const encore = of === undefined ? undefined : { of, guidance: [] };
			writer.begin({ id, ir, startedAt: 1, encore });
			writer.finish(id, failed, at);
		};
		const asks = (id: string) => {
			writer.begin({ id, ir, startedAt: 1 });
			writer.start(id, hold, 2);
			writer.ask(id, hold, { key: "k", prompt: "Go?", inputs: {} }, 3);
		};
		writer.begin({ id: "running", ir, startedAt: 1 });
		settles("fresh", Date.now() - 23 * hour);
		settles("marked");
		reader.setKeep(["marked"], true);
		asks("held");
		writer.finish("held", failed, old);
		asks("ruled");
		writer.finish("ruled", failed, old);
		reader.rule({ concert: "ruled", ...hold, key: "k" }, { outcome: "ok" });
		asks("used");
		reader.rule({ concert: "used", ...hold, key: "k" }, { outcome: "ok" });
		writer.settle("used", hold, { outcome: "ok", outputs: {} }, 4);
		writer.finish("used", { outcome: "failed", reason: "x" }, old);
		settles("base");
		settles("encore", old, "base");
		settles("plain");

		const claim = (id: string) =>
			reader.expiring(
				id,
				async (row) => `had ${row.id}`,
				Number.POSITIVE_INFINITY,
			);
		const free = { result: expect.stringContaining("had") };
		for (const [id, own, claimed] of [
			["running", true, "spared"],
			["fresh", true, "spared"],
			["marked", true, "spared"],
			["held", true, "spared"],
			["ruled", true, "spared"],
			["base", false, "spared"],
			["used", false, free],
			["encore", false, free],
			["plain", false, free],
		] as const) {
			expect(reader.spares(id), id).toBe(own);
			expect(await claim(id), id).toEqual(claimed);
		}
		await reader.pruning("plain", async () => {
			expect(await claim("plain")).toBe("taken");
		});
		reader.remove("plain");
		expect(await claim("plain")).toBe("taken");
		await reader.expiring(
			"encore",
			async () => {
				expect(() => reader.setKeep(["encore"], true)).toThrow(Unkeepable);
			},
			Number.POSITIVE_INFINITY,
		);
	} finally {
		reader.close();
		writer.close();
	}
});

test("a retention rule's claim is refused once the tour is newer than the rule knew", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const writer = openWriter(path);
	const reader = openRecord(path);
	try {
		const ir = await fixtureIr();
		const done = { ...A, outcome: "ok" as const, outputs: {} };
		const settles = (id: string, at: number) => {
			writer.begin({ id, ir, startedAt: 1, tour: "t" });
			writer.finish(id, done, at);
		};
		const claim = (tourTime: number) =>
			reader.expiring("old", async () => "claimed", tourTime);
		settles("old", 10);
		settles("newer", 20);
		expect(await claim(20)).toEqual({ result: "claimed" });
		expect(await claim(19)).toBe("renewed");
		writer.begin({ id: "running", ir, startedAt: 30, tour: "t" });
		expect(await claim(20)).toBe("renewed");
		expect(await claim(Number.POSITIVE_INFINITY)).toEqual({
			result: "claimed",
		});
	} finally {
		reader.close();
		writer.close();
	}
});

test("enrichments reads the enriched current instances of the concerts named, none stale", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	const ir = await fixtureIr();
	const b = { node: "b", expansion: "" };
	for (const id of ["c", "d", "e"]) {
		record.begin({ id, ir, startedAt: 1 });
		record.start(id, A, 2);
		record.settle(
			id,
			A,
			{ outcome: "ok", outputs: {}, enrichment: { n: id } },
			3,
		);
		record.start(id, b, 3);
		record.settle(id, b, { outcome: "failed", reason: "x" }, 4);
		record.finish(id, { outcome: "failed", reason: "x" }, 5);
	}
	record.resume({ id: "c", ir });
	record.start("c", b, 6);
	record.settle(
		"c",
		b,
		{ outcome: "ok", outputs: {}, enrichment: { n: "c2" } },
		7,
	);
	expect(openRecord(path).enrichments(["c", "d"])).toEqual([
		{ concert: "c", node: "b", enrichment: { n: "c2" } },
		{ concert: "d", node: "a", enrichment: { n: "d" } },
	]);
	record.close();
});

test("an enrichment is stored in its instance's row alone, and only the settled event of the attempt that left it reads with it", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const record = openWriter(path);
	const ir = await fixtureIr();
	record.begin({ id: "c", ir, startedAt: 1 });
	record.start("c", A, 2);
	record.settle(
		"c",
		A,
		{ outcome: "failed", reason: "x", enrichment: { n: 1 } },
		3,
	);
	record.finish("c", { outcome: "failed", reason: "x" }, 4);
	record.resume({ id: "c", ir });
	// In one millisecond, so that the time alone does not tell the two events apart.
	record.start("c", A, 5);
	record.settle(
		"c",
		A,
		{ outcome: "ok", outputs: {}, enrichment: { n: 2 } },
		5,
	);
	const reader = openRecord(path);
	expect(
		reader.events("c").map((e) => [e.type, "enrichment" in e && e.enrichment]),
	).toEqual([
		["running", false],
		["settled", false],
		["running", false],
		["settled", { n: 2 }],
	]);
	reader.close();
	const db = new Database(path, { readonly: true });
	expect(
		db.query("SELECT 1 FROM events WHERE body LIKE '%enrichment%'").all(),
	).toEqual([]);
	db.close();
	record.close();
});

test("a tour slug is dot-separated lower-case hyphen-joined words of at most 64 characters", () => {
	expect(TOUR_MAX_LENGTH).toBe(64);
	expect(new RegExp(`^${TOUR_SEGMENT}$`).test("release-2")).toBe(true);
	const verdicts = Object.fromEntries(
		[
			"release-2.part-3",
			"spring-tour",
			"0",
			"a".repeat(64),
			"a".repeat(65),
			"",
			".release",
			"release.",
			"release..part",
			"Release",
			"release--part",
			"-release",
			"release_part",
		].map((slug) => [slug, isTourSlug(slug)]),
	);
	expect(verdicts).toEqual({
		"release-2.part-3": true,
		"spring-tour": true,
		"0": true,
		["a".repeat(64)]: true,
		["a".repeat(65)]: false,
		"": false,
		".release": false,
		"release.": false,
		"release..part": false,
		Release: false,
		"release--part": false,
		"-release": false,
		release_part: false,
	});
});

async function factsFixture(behaviour: {
	environment: Host["environment"];
	code?: () => Promise<() => unknown>;
}) {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const host: Host = {
		name: "alpha",
		kinds: [],
		types: [],
		config: {},
		validate: () => [],
		bounds: () => ({}),
		environment: behaviour.environment,
	};
	const options = {
		ir: await fixtureIr(
			join(import.meta.dir, "../../../ir/fixtures/minimal.json"),
		),
		config: layered([coreDefaults(dir, "w")]),
		hosts: [host],
		roots: { user: dir, packs: {} },
		loadCode: behaviour.code ?? (async () => () => ({ text: "hello" })),
		recordPath: path,
		dir: join(dir, "concerts"),
		concurrency: 1,
	};
	return { path, host, options };
}

test("shared and inline IR give the same recorded IR", async () => {
	const { path, options } = await factsFixture({
		environment: () => ({ place: "/checkout" }),
	});
	const inline = { ...options.ir, irVersion: "1.3" };
	const shared = {
		...inline,
		schemas: { text: { type: "string" } },
		nodes: inline.nodes.map((n) => ({
			...n,
			in: { name: "text" },
			out: { text: "text" },
		})),
	};
	const loaded = parseIr(shared);
	expect(loaded.ok).toBe(true);
	if (!loaded.ok) return;
	const first = await perform({ ...options, ir: inline });
	expect((await first.done).outcome).toBe("ok");
	const second = await perform({ ...options, ir: loaded.ir });
	expect((await second.done).outcome).toBe("ok");
	const reader = openRecord(path);
	try {
		expect(reader.find(first.id)?.ir).toEqual(inline);
		expect(reader.find(second.id)?.ir).toEqual(inline);
	} finally {
		reader.close();
	}
});

test("a concert records each host's facts at perform start and replaces them on resume", async () => {
	let place = "/checkout/first";
	let fail = true;
	const { path, host, options } = await factsFixture({
		environment: () => ({ place, nested: { n: 2 }, absent: null }),
		code: async () => () => {
			if (fail) throw new Error("first attempt");
			return { text: "hello" };
		},
	});
	const other: Host = {
		...host,
		name: "beta",
		environment: () => ({ mode: "test" }),
	};
	const both = { ...options, hosts: [host, other] };
	const first = await perform(both);
	expect((await first.done).outcome).toBe("failed");
	place = "/checkout/second";
	const reader = openRecord(path);
	try {
		expect(reader.find(first.id)).toHaveProperty("facts", {
			alpha: { place: "/checkout/first", nested: { n: 2 }, absent: null },
			beta: { mode: "test" },
		});
		fail = false;
		const resumed = await perform({ ...both, resume: first.id });
		expect((await resumed.done).outcome).toBe("ok");
		expect(reader.find(first.id)).toHaveProperty("facts", {
			alpha: { place: "/checkout/second", nested: { n: 2 }, absent: null },
			beta: { mode: "test" },
		});
		place = "/checkout/third";
		const encore = await perform({
			...both,
			encore: { of: first.id, guidance: [] },
		});
		expect((await encore.done).outcome).toBe("ok");
		expect(reader.find(encore.id)).toHaveProperty("facts", {
			alpha: { place: "/checkout/third", nested: { n: 2 }, absent: null },
			beta: { mode: "test" },
		});
		expect(reader.find(first.id)).toMatchObject({
			facts: { alpha: { place: "/checkout/second" } },
		});
	} finally {
		reader.close();
	}
});

test("a reader sees a new concert's facts in its running row", async () => {
	const held = Promise.withResolvers<void>();
	let settled = false;
	const { path, options } = await factsFixture({
		environment: () => ({ place: "/checkout" }),
		code: async () => async () => {
			await held.promise;
			return { text: "hello" };
		},
	});
	const reader = openRecord(path);
	const seen: (Record<string, unknown> | undefined)[] = [];
	const polling = until(() => {
		const [row] = reader.concerts();
		if (row?.status === "running") seen.push(row.facts);
		return settled;
	});
	try {
		const concert = await perform(options);
		await Bun.sleep(50);
		held.resolve();
		await concert.done;
		settled = true;
		await polling;
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every((facts) => facts?.alpha !== undefined)).toBe(true);
	} finally {
		settled = true;
		held.resolve();
		reader.close();
	}
});

test("a resume shows no facts until its hosts give its own, then shows them during the attempt", async () => {
	const hosts = Promise.withResolvers<void>();
	const code = Promise.withResolvers<void>();
	let attempt = 0;
	const { path, options } = await factsFixture({
		environment: async () => {
			if (attempt > 0) await hosts.promise;
			return { place: attempt > 0 ? "/second" : "/first" };
		},
		code: async () => async () => {
			if (attempt === 0) throw new Error("first attempt");
			await code.promise;
			return { text: "hello" };
		},
	});
	const reader = openRecord(path);
	try {
		const first = await perform(options);
		await first.done;
		expect(reader.find(first.id)).toMatchObject({
			facts: { alpha: { place: "/first" } },
		});
		attempt = 1;
		const resumed = await perform({ ...options, resume: first.id });
		const pending = reader.find(first.id);
		expect(pending).toMatchObject({ status: "running" });
		expect(pending).not.toHaveProperty("facts");
		hosts.resolve();
		await Bun.sleep(50);
		expect(reader.find(first.id)).toMatchObject({
			status: "running",
			facts: { alpha: { place: "/second" } },
		});
		code.resolve();
		await resumed.done;
	} finally {
		hosts.resolve();
		code.resolve();
		reader.close();
	}
});

test("a resume counts the time its hosts take to give their facts against its timeout", async () => {
	let slow = false;
	const { options } = await factsFixture({
		environment: async () => {
			if (slow) await Bun.sleep(150);
			return { place: "/checkout" };
		},
		code: async () => () => ({ text: "hello" }),
	});
	const missing = {
		source: join(dir, "gone.txt"),
		ref: { path: "ab/gone.txt", contentHash: "sha256:ab" },
		origin: "--file",
	};
	const first = await perform({ ...options, stage: [missing] });
	await first.done;
	slow = true;
	const resumed = await perform({
		...options,
		resume: first.id,
		limits: { timeout: 30 },
	});
	expect((await resumed.done).outcome).toBe("failed");
});

test("a concert whose staged file is gone still records its facts, and a resume whose host fails keeps none of the earlier attempt's", async () => {
	let broken = false;
	const { path, options } = await factsFixture({
		environment: () => {
			if (broken) throw new Error("no checkout");
			return { place: "/checkout" };
		},
	});
	const missing = {
		source: join(dir, "gone.txt"),
		ref: { path: "ab/gone.txt", contentHash: "sha256:ab" },
		origin: "--file",
	};
	const first = await perform({ ...options, stage: [missing] });
	expect((await first.done).outcome).toBe("failed");
	const reader = openRecord(path);
	try {
		expect(reader.find(first.id)).toHaveProperty("facts", {
			alpha: { place: "/checkout" },
		});
		broken = true;
		const resumed = await perform({
			...options,
			resume: first.id,
			stage: [missing],
		});
		expect((await resumed.done).outcome).toBe("failed");
		expect(reader.find(first.id)).not.toHaveProperty("facts");
	} finally {
		reader.close();
	}
});

test("a resume whose host fails stages nothing, keeps the earlier staged file and reports the host", async () => {
	let broken = false;
	const { options } = await factsFixture({
		environment: () => {
			if (broken) throw new Error("no checkout");
			return { place: "/checkout" };
		},
		code: async () => () => {
			throw new Error("first attempt");
		},
	});
	const source = join(dir, "a.txt");
	await writeFile(source, "one");
	const ref = stagedRef("a.txt", new TextEncoder().encode("one"));
	const staged = [{ source, ref, origin: "--file" }];
	const first = await perform({ ...options, stage: staged });
	await first.done;
	const kept = join(dir, "concerts", first.id, "artifacts", ref.path);
	expect(await Bun.file(kept).text()).toBe("one");
	await writeFile(source, "two");
	broken = true;
	const resumed = await perform({
		...options,
		resume: first.id,
		stage: staged,
	});
	expect(await resumed.done).toMatchObject({
		outcome: "failed",
		reason: expect.stringContaining("no checkout"),
	});
	expect(await Bun.file(kept).text()).toBe("one");
});

test("a facts column that is not JSON of an object of objects is read as no facts", async () => {
	const { path, options } = await factsFixture({
		environment: () => ({ place: "/checkout" }),
	});
	const concert = await perform(options);
	await concert.done;
	const reader = openRecord(path);
	try {
		for (const column of [
			"[1,2]",
			'{"alpha":1}',
			'{"alpha":[1]}',
			"{not json",
		]) {
			const db = new Database(path);
			db.exec(`UPDATE concerts SET facts = '${column}'`);
			db.close();
			expect(reader.find(concert.id)).not.toHaveProperty("facts");
		}
	} finally {
		reader.close();
	}
});

test("a performed concert records the text of each parsed config layer, lowest first, which parses again to the same config", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const layer = (text: string, file: string) =>
		parseLayer(text, { file, layer: "workspace", paths: [["mode", "path"]] });
	const lower = layer(
		"mode: { path: rel, keep: a, n: .inf }\n",
		"/w/.maestro/config.yaml",
	);
	const upper = layer("mode: !replace { keep: b }\n", "/w/.maestro/more.yaml");
	const config = layered([coreDefaults(dir, "w"), lower, upper]);
	const concert = await perform({
		ir: await fixtureIr(
			join(import.meta.dir, "../../../ir/fixtures/minimal.json"),
		),
		config,
		hosts: [],
		roots: { user: dir, packs: {} },
		loadCode: async () => (inputs: Readonly<Record<string, unknown>>) => ({
			text: `Hello, ${String(inputs.name)}`,
		}),
		recordPath: path,
		dir: join(dir, "concerts"),
		concurrency: 1,
		workspaceDir: "/w",
	});
	expect(await concert.done).toMatchObject({ outcome: "ok" });
	const reader = openRecord(path);
	try {
		const snapshot = reader.find(concert.id)?.snapshot;
		if (snapshot === undefined || snapshot === "unreadable")
			throw new Error("no snapshot was recorded");
		expect(snapshot.workspace).toBe("/w");
		expect(snapshot.layers.map((l) => l.from)).toEqual([
			{
				file: "/w/.maestro/config.yaml",
				layer: "workspace",
				paths: [["mode", "path"]],
			},
			{
				file: "/w/.maestro/more.yaml",
				layer: "workspace",
				paths: [["mode", "path"]],
			},
		]);
		expect(
			snapshot.layers.map((l) => layered([parseLayer(l.text, l.from)]).values),
		).toEqual([
			{
				mode: {
					path: "/w/.maestro/rel",
					keep: "a",
					n: Number.POSITIVE_INFINITY,
				},
			},
			{ mode: { keep: "b" } },
		]);
	} finally {
		reader.close();
	}
});

test("a snapshot whose layer holds a fix as a string still reads, without the fix", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	openRecord(path).close();
	const from = { layer: "user" as const, file: "/u/config.yaml" };
	const db = new Database(path);
	db.exec(
		`INSERT INTO concerts (id, composition, pack, pid, status, started_at, workspace, module_dir, ir_zstd, snapshot)
		VALUES ('c', 'greet', 'demo', 1, 'ok', 1, 'w', '/m', ?, ?)`,
		[
			Bun.zstdCompressSync(JSON.stringify(await fixtureIr())),
			JSON.stringify({
				layers: [{ text: "a: 1\n", from: { ...from, fix: "Set that key" } }],
			}),
		],
	);
	db.close();
	const reader = openRecord(path);
	try {
		expect(reader.find("c")?.snapshot).toStrictEqual({
			layers: [{ text: "a: 1\n", from }],
		});
	} finally {
		reader.close();
	}
});

const maestroLayer = (by: "encore" | "resume", request: string) => ({
	text: `encore: !replace ${request}\n`,
	from: {
		layer: "flag" as const,
		flag: `maestro ${by}`,
		key: "encore",
		base: "/",
	},
});
const typedLayer = {
	text: 'encore: {"guidance":["Typed"]}\n',
	from: {
		layer: "flag" as const,
		flag: '-c encore={"guidance":["Typed"]}',
		key: "encore",
		base: "/w",
	},
};
const START = { commit: "c0", base: "b0" };

async function upgradedEncore(snapshot: string) {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const ir = await fixtureIr();
	const writer = openWriter(path);
	writer.begin({ id: "first", ir, startedAt: 1 });
	writer.finish("first", { outcome: "failed", reason: "x" }, 2);
	const encore = { of: "first", guidance: [] };
	writer.begin({ id: "again", ir, startedAt: 3, encore });
	writer.finish("again", { outcome: "failed", reason: "x" }, 4);
	writer.close();
	const old = new Database(path);
	old.exec("DROP TABLE encores; PRAGMA user_version = 16");
	old.exec("UPDATE concerts SET snapshot = ? WHERE id = 'again'", [snapshot]);
	old.close();
	const reader = openRecord(path);
	try {
		return {
			request: reader.encore("again"),
			snapshot: reader.find("again")?.snapshot,
		};
	} finally {
		reader.close();
	}
}

test.each([
	[
		"with its start, leaving an encore key the operator typed",
		[
			typedLayer,
			maestroLayer(
				"encore",
				JSON.stringify({ guidance: ["Shorter"], start: START }),
			),
		],
		{ of: "first", guidance: ["Shorter"], start: START },
		[typedLayer],
	],
	[
		"from before guidance existed, with no words",
		[maestroLayer("encore", JSON.stringify({ start: START }))],
		{ of: "first", guidance: [], start: START },
		[],
	],
])(
	"the upgrade stores an encore's request %s",
	async (_, layers, request, left) => {
		expect(await upgradedEncore(JSON.stringify({ layers }))).toEqual({
			request,
			snapshot: { layers: left },
		});
	},
);

test.each([
	["a request the operator alone typed", [typedLayer]],
	["a request that is no object", [maestroLayer("encore", "null")]],
	["guidance that is no list", [maestroLayer("encore", '{"guidance":"x"}')]],
	["words that are no text", [maestroLayer("encore", '{"guidance":[1]}')]],
	[
		"a rejection that is no text",
		[maestroLayer("encore", '{"guidance":["x"],"rejected":1}')],
	],
])("the upgrade leaves an encore with %s as it is", async (_, layers) => {
	expect(await upgradedEncore(JSON.stringify({ layers }))).toEqual({
		request: undefined,
		snapshot: { layers },
	});
});

test("the upgrade leaves an encore with an unreadable snapshot as it is", async () => {
	expect(await upgradedEncore("[")).toEqual({
		request: undefined,
		snapshot: "unreadable",
	});
});

test.each([
	["malformed JSON", "["],
	["a later format", '{"format":"future"}'],
	["a workspace that is no path", '{"workspace":5,"layers":[]}'],
	[
		"layers in the entries form",
		'{"layers":[{"source":{"layer":"user"},"entries":{"a":{"value":1}}}]}',
	],
	[
		"a file layer whose base is no path",
		'{"layers":[{"text":"packs: [rel]\\n","from":{"layer":"user","file":"/u/config.yaml","base":5}}]}',
	],
	[
		"a flag layer with no base",
		'{"layers":[{"text":"a: 1\\n","from":{"layer":"flag","flag":"-c a=1","key":"a"}}]}',
	],
	[
		"a layer with no text",
		'{"layers":[{"from":{"layer":"user","file":"/u/config.yaml"}}]}',
	],
	[
		"a layer whose text is no string",
		'{"layers":[{"text":5,"from":{"layer":"user","file":"/u/config.yaml"}}]}',
	],
	[
		"a layer read with no layer name",
		'{"layers":[{"text":"a: 1\\n","from":{"file":"/u/config.yaml"}}]}',
	],
	[
		"a layer named for none of the layers",
		'{"layers":[{"text":"a: 1\\n","from":{"layer":"elsewhere","file":"/u/config.yaml"}}]}',
	],
	[
		"a layer whose concert is no string",
		'{"layers":[{"text":"a: 1\\n","from":{"layer":"user","file":"/u/config.yaml","concert":5}}]}',
	],
	[
		"path keys that are not key paths",
		'{"layers":[{"text":"a: 1\\n","from":{"layer":"user","file":"/u/c.yaml","paths":["a"]}}]}',
	],
])(
	"a concert whose snapshot is %s reads as unreadable, beside its other columns",
	async (_kind, column) => {
		dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
		const path = join(dir, "record.db");
		const writer = openRecord(path);
		writer.close();
		const db = new Database(path);
		db.exec(
			`INSERT INTO concerts (id, composition, pack, pid, status, started_at, workspace, module_dir, ir_zstd, snapshot)
		VALUES ('c', 'greet', 'demo', 1, 'ok', 1, 'w', '/m', ?, ?)`,
			[Bun.zstdCompressSync(JSON.stringify(await fixtureIr())), column],
		);
		db.close();
		const reader = openRecord(path);
		try {
			expect(reader.find("c")).toMatchObject({
				id: "c",
				snapshot: "unreadable",
			});
		} finally {
			reader.close();
		}
	},
);

test("a stored value of an unknown shape is refused as it is read, and note counts of one read as none", async () => {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	const writer = openWriter(path);
	writer.begin({ id: "c", ir: await fixtureIr(), startedAt: 1 });
	writer.close();
	using db = new Database(path);
	db.exec(
		`UPDATE concerts SET params = '[]', config = '[1]', presets = '"fast"', limits = '{"tokens":"5"}', notes = '{"Lessons":["a"]}'`,
	);
	const reader = openRecord(path);
	const found = reader.find("c");
	reader.close();
	for (const value of ["params", "config", "presets", "limits"] as const)
		expect(() => found?.[value]).toThrow(UnreadableConcert);
	expect(found?.notes).toBeUndefined();
});

const HOLD = { node: "hold", expansion: "" };
const HOLD_REQUEST = { key: "k", prompt: "Go?", inputs: {} };

async function timing(file: string) {
	dir = await mkdtemp(join(tmpdir(), "maestro-record-"));
	const path = join(dir, "record.db");
	return {
		ir: file === "hold" ? await approvalIr() : await fixtureIr(file),
		record: openWriter(path),
		live: openRecord(path),
		// Reads as if the process performing the concert were gone.
		lost: openRecord(path, { alive: () => false }),
		at: (ms: number) => setSystemTime(new Date(ms)),
	};
}

test("time is held from when only approvals are left until the last of them is ruled on, then stopped until the resume", async () => {
	const { ir, record, live, lost, at } = await timing(
		join(import.meta.dir, "../../../ir/fixtures/approval.json"),
	);
	const plan = { node: "plan", expansion: "" };
	const [a, b] = ["[a]", "[b]"].map((expansion) => ({
		node: "each/approve",
		expansion,
	})) as [NodeInstance, NodeInstance];
	record.begin({ id: "c", ir, startedAt: 1_000 });
	record.start("c", plan, 1_000);
	record.settle("c", plan, { outcome: "ok", outputs: {} }, 1_010);
	record.start("c", { node: "each", expansion: "" }, 1_015);
	for (const hold of [a, b]) {
		record.start("c", hold, 1_020);
		record.ask("c", hold, HOLD_REQUEST, 1_020);
	}
	at(1_050);
	expect(live.times("c")).toEqual({
		elapsedMs: 50,
		split: { heldMs: 30, stoppedMs: 0 },
	});
	live.rule({ concert: "c", ...a, key: "k" }, { outcome: "ok" });
	record.note("c", b, { type: "log", line: "still here" }, 1_060);
	at(1_100);
	expect(lost.times("c").split).toEqual({ heldMs: 80, stoppedMs: 0 });
	at(1_110);
	lost.rule({ concert: "c", ...b, key: "k" }, { outcome: "ok" });
	at(1_130);
	record.resume({ id: "c", ir });
	at(1_135);
	expect(live.times("c")).toEqual({
		elapsedMs: 135,
		split: { heldMs: 90, stoppedMs: 20 },
	});
});

test.each([
	["after its other step settled", true],
	["while its other step was running", false],
])(
	"ruling on a concert lost %s does not add working time",
	async (_, settled) => {
		const { ir: approval, record, live, lost, at } = await timing("hold");
		const { nodes } = await fixtureIr(
			join(import.meta.dir, "../../../ir/fixtures/minimal.json"),
		);
		const ir = { ...approval, nodes: [...approval.nodes, ...nodes] };
		try {
			record.begin({ id: "c", ir, startedAt: 1_000 });
			const step = { node: "greet", expansion: "" };
			record.start("c", step, 1_000);
			record.start("c", HOLD, 1_020);
			if (settled)
				record.settle("c", step, { outcome: "ok", outputs: {} }, 1_020);
			record.ask("c", HOLD, HOLD_REQUEST, 1_020);
			at(1_050);
			const before = lost.times("c");
			at(1_100);
			lost.rule(
				{ concert: "c", ...HOLD, key: "k" },
				{ outcome: "rejected", reason: "Too soon" },
			);
			const after = lost.times("c");
			const working = ({ elapsedMs, split }: ReturnType<Records["times"]>) =>
				split && elapsedMs - split.heldMs - split.stoppedMs;
			expect(working(before)).toBe(20);
			expect(working(after)).toBe(20);
			const eventTypes = lost.events("c").map(({ type }): string => type);
			expect(eventTypes).toContain("ruled");
		} finally {
			record.close();
			live.close();
			lost.close();
		}
	},
);

test("a resume lost before its first event adds no work, and the gap goes on from its start", async () => {
	const { ir: approval, record, lost, at } = await timing("hold");
	const { nodes } = await fixtureIr(
		join(import.meta.dir, "../../../ir/fixtures/minimal.json"),
	);
	const greet = { node: "greet", expansion: "" };
	const ir = { ...approval, nodes: [...approval.nodes, ...nodes] };
	record.begin({ id: "c", ir, startedAt: 0 });
	record.start("c", greet, 0);
	record.start("c", HOLD, 0);
	record.ask("c", HOLD, HOLD_REQUEST, 0);
	record.note("c", greet, { type: "log", line: "still working" }, 3_720_000);
	at(4_320_000);
	expect(lost.times("c")).toEqual({
		elapsedMs: 4_320_000,
		split: { heldMs: 600_000, stoppedMs: 0 },
	});
	at(36_120_000);
	lost.rule({ concert: "c", ...HOLD, key: "k" }, { outcome: "ok" });
	at(43_320_000);
	record.resume({ id: "c", ir });
	at(44_520_000);
	expect(lost.times("c")).toEqual({
		elapsedMs: 44_520_000,
		split: { heldMs: 32_400_000, stoppedMs: 8_400_000 },
	});
});

test("a gap is stopped from its start when its only ruling came before it", async () => {
	const { ir, record, live, lost, at } = await timing("hold");
	record.begin({ id: "c", ir, startedAt: 1_000 });
	record.start("c", HOLD, 1_020);
	record.ask("c", HOLD, HOLD_REQUEST, 1_020);
	at(1_030);
	live.rule({ concert: "c", ...HOLD, key: "k" }, { outcome: "ok" });
	record.note("c", HOLD, { type: "log", line: "last" }, 1_040);
	at(1_100);
	expect(lost.times("c").split).toEqual({ heldMs: 20, stoppedMs: 60 });
});

test("a concert that asked nothing splits into work and stopped time, up to its settlement", async () => {
	const { ir, record, live, lost, at } = await timing(IR_FIXTURE);
	record.begin({ id: "c", ir, startedAt: 1_000 });
	at(1_010);
	expect(lost.times("c").split).toEqual({ heldMs: 0, stoppedMs: 10 });
	record.resume({ id: "c", ir });
	record.start("c", A, 1_015);
	// A step may fail with the reason that a lost process gets.
	const ended = { outcome: "failed", reason: PROCESS_EXITED } as const;
	record.settle("c", A, ended, 1_030);
	record.finish("c", { ...A, ...ended }, 1_030);
	at(1_100);
	const settled = { elapsedMs: 30, split: { heldMs: 0, stoppedMs: 10 } };
	expect(live.times("c")).toEqual(settled);
	record.resume({ id: "c", ir });
	expect(live.times("c")).toEqual({
		elapsedMs: 100,
		split: { heldMs: 0, stoppedMs: 80 },
	});
});

test.each([
	["during a wait", 1_060, 1_040, undefined, 1_100, 40],
	["to before a wait that then ends", 1_060, 1_060, 1_040, 1_100, 0],
	["before the settlement", 1_020, 1_020, 1_060, 1_050, 30],
])(
	"a clock set back %s counts no time twice",
	async (_, start, ask, settle, end, heldMs) => {
		const { ir, record, live } = await timing("hold");
		record.begin({ id: "c", ir, startedAt: 1_000 });
		record.start("c", HOLD, start);
		record.ask("c", HOLD, HOLD_REQUEST, ask);
		if (settle)
			record.settle("c", HOLD, { outcome: "ok", outputs: {} }, settle);
		record.finish("c", { outcome: "failed", reason: "x" }, end);
		expect(live.times("c").split).toEqual({ heldMs, stoppedMs: 0 });
	},
);

test("a clock set back across a resume counts no earlier event again, and no part passes the elapsed time", async () => {
	const { ir, record, live, at } = await timing("hold");
	const failed = { outcome: "failed", reason: "x" } as const;
	record.begin({ id: "c", ir, startedAt: 1_000 });
	record.start("c", HOLD, 1_020);
	record.ask("c", HOLD, HOLD_REQUEST, 1_020);
	record.settle("c", HOLD, { outcome: "ok", outputs: {} }, 1_060);
	record.finish("c", failed, 1_100);
	at(1_050);
	record.resume({ id: "c", ir });
	record.finish("c", failed, 1_080);
	expect(live.times("c").split).toEqual({ heldMs: 30, stoppedMs: 0 });
	at(1_200);
	record.resume({ id: "c", ir });
	record.finish("c", failed, 1_100);
	expect(live.times("c")).toEqual({
		elapsedMs: 100,
		split: { heldMs: 30, stoppedMs: 70 },
	});
	at(1_201);
	record.resume({ id: "c", ir });
	record.finish("c", failed, 1_020);
	expect(live.times("c").split).toEqual({ heldMs: 20, stoppedMs: 0 });
});

test("an upgrade leaves the split unknown for good where an earlier step is stale, reused or performed again", async () => {
	const { ir, record, live } = await timing(IR_FIXTURE);
	const ids = ["stale", "reused", "again", "once"];
	for (const id of ids) {
		record.begin({ id, ir, startedAt: 1_000 });
		record.start(id, A, 1_000);
		record.settle(id, A, { outcome: "ok", outputs: {} }, 1_010);
	}
	record.reuse("reused", A, 1_020);
	for (const id of ids)
		record.finish(id, { outcome: "failed", reason: "x" }, 1_030);
	record.close();
	live.close();
	const path = join(dir, "record.db");
	const old = new Database(path);
	old.exec(`UPDATE instances SET stale = 1 WHERE concert = 'stale';
	INSERT INTO events (concert, node, expansion, at, body) VALUES ('again', 'a', '', 1020, '{"type":"running"}');
	DROP TABLE encores;
	DROP INDEX events_by_change;
	ALTER TABLE concerts DROP COLUMN held_ms;
	ALTER TABLE concerts DROP COLUMN stopped_ms;
	ALTER TABLE concerts DROP COLUMN resumed_at;
	ALTER TABLE concerts DROP COLUMN resumed_after;
	ALTER TABLE concerts DROP COLUMN process;
	ALTER TABLE concerts DROP COLUMN keep;
	PRAGMA user_version = 13`);
	old.close();
	const upgraded = openRecord(path);
	const times = () => ids.map((id) => upgraded.times(id));
	const known = { elapsedMs: 30, split: { heldMs: 0, stoppedMs: 0 } };
	const total = { elapsedMs: 30 };
	expect(times()).toEqual([total, total, total, known]);
	const writer = openWriter(path);
	writer.resume({ id: "reused", ir });
	writer.finish("reused", { outcome: "failed", reason: "x" }, 1_030);
	expect(times()).toEqual([total, total, total, known]);
	writer.close();
	upgraded.close();
});
