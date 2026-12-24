import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { transcript } from "@maestro/transcript";
import { record } from "./record-fixtures";

const dirs: string[] = [];
const tmp = () => {
	const dir = mkdtempSync(join(tmpdir(), "record-test-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

// A checkout that pins version 9.9.9 and holds one older recording.
function checkout() {
	const root = tmp();
	writeFileSync(
		join(root, "mise.toml"),
		'[tools]\nclaude = "9.9.9"\npi = "9.9.9"\n',
	);
	for (const harness of ["claude", "pi"]) {
		const old = join(root, `packages/harness-${harness}/fixtures/1.0.0`);
		mkdirSync(old, { recursive: true });
		writeFileSync(join(old, "run.jsonl"), "old\n");
	}
	return root;
}

function committed(root: string, harness: "claude" | "pi") {
	const fixtures = join(root, `packages/harness-${harness}/fixtures`);
	return Object.fromEntries(
		[...new Bun.Glob("**/*").scanSync({ cwd: fixtures })]
			.toSorted()
			.map((file) => [file, readFileSync(join(fixtures, file), "utf8")]),
	);
}

const print = (...lines: object[]) =>
	lines.map((line) => `printf '%s\\n' '${JSON.stringify(line)}'`).join("\n");

function standIn(name: string, body: string, version = "9.9.9", probe = "") {
	const bin = join(tmp(), name);
	writeFileSync(
		bin,
		`#!/bin/bash\n[ "$1" = --version ] && { ${probe}\necho "${version} (stand-in)"; exit 0; }\n${body}\n`,
		{ mode: 0o755 },
	);
	return bin;
}

const DONE = { type: "result", subtype: "success", result: "ok" };
const REFUSED = [
	{
		type: "assistant",
		error: "authentication_failed",
		message: { id: "m", content: [{ type: "text", text: "Not logged in" }] },
	},
	{ ...DONE, is_error: true, result: "Not logged in" },
];
const BOUNDARY = { type: "system", subtype: "compact_boundary" };

type Claude = {
	ran?: object[];
	refused?: object[];
	compacted?: object[];
	filled?: object[];
	after?: string;
	probe?: string;
};

// Without a token it refuses the login; a resumed run of the long session reports `compacted`.
function claude({
	ran = [DONE],
	refused = REFUSED,
	compacted = [BOUNDARY, DONE],
	filled = ran,
	after = "",
	probe,
}: Claude = {}) {
	return standIn(
		"claude",
		`prompt=$(cat)
if [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ]; then
${print(...refused)}
exit 0
fi
while [ $# -gt 0 ]; do
[ "$1" = --session-id ] && { mkdir -p "$CLAUDE_CONFIG_DIR/projects/-lane"; echo "{}" > "$CLAUDE_CONFIG_DIR/projects/-lane/$2.jsonl"; }
[ "$1" = --resume ] && resumed=1
shift
done
[ -n "$resumed" ] && echo resumed
if [ -n "$resumed" ] && [ "$prompt" = "Reply with ok only." ]; then
${print(...compacted)}
elif [[ $prompt == "Keep this text"* ]]; then
${print(...filled)}
else
${print(...ran)}
fi
${after}`,
		undefined,
		probe,
	);
}

const TOKEN = "tok-1234567890";

const recordClaude = (root: string, bin: string, token = TOKEN) =>
	record("claude", { root, bin, token, home: "/home/someone" });

function recordInTemp(
	name: "claude" | "pi",
	root: string,
	bin: string,
	{
		token,
		agentDir,
		kept,
		scratch = tmp(),
	}: { token?: string; agentDir?: string; kept?: string; scratch?: string },
) {
	const run = Bun.spawnSync({
		cmd: [
			process.execPath,
			"-e",
			`import { record } from '${join(import.meta.dir, "record-fixtures.ts")}';
const options = JSON.parse(process.argv[1]);
await record('${name}', { ...options, token: process.env.CLAUDE_CODE_OAUTH_TOKEN }).catch((error) => {
	console.error(error.message);
	process.exit(1);
});`,
			JSON.stringify({ root, bin, agentDir, kept }),
		],
		cwd: scratch,
		env: {
			PATH: process.env.PATH,
			HOME: scratch,
			TMPDIR: scratch,
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
			CLAUDE_CODE_OAUTH_TOKEN: token,
		},
	});
	return { run, scratch };
}

const session = { type: "session", version: 3 };
const settled = { type: "agent_settled", aborted: false };
const failed = {
	type: "message_end",
	message: {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "OpenAI API error (401): bad key",
	},
};

function pi(body: string) {
	return standIn(
		"pi",
		`${print(session)}
if grep -q sk-invalid "$PI_CODING_AGENT_DIR/auth.json" 2>/dev/null; then
${print(failed)}
sleep 0.3
echo 'after the error'
else
${body}
fi
${print(settled)}`,
	);
}

describe("record-fixtures", () => {
	test("claude's scenarios replace the fixtures folder with one named for the pin", async () => {
		const root = checkout();
		await recordClaude(root, claude());
		const files = committed(root, "claude");
		expect(Object.keys(files)).toEqual([
			"9.9.9/compaction.jsonl",
			"9.9.9/error-not-logged-in.jsonl",
			"9.9.9/run.jsonl",
			"9.9.9/session-1.jsonl",
			"9.9.9/session-2.jsonl",
		]);
		expect(files["9.9.9/session-1.jsonl"]).not.toContain("resumed");
		expect(files["9.9.9/session-2.jsonl"]).toStartWith("resumed\n");
		expect(files["9.9.9/compaction.jsonl"]).toContain("compact_boundary");
		expect(files["9.9.9/error-not-logged-in.jsonl"]).toContain("Not logged in");
	});

	test("pi records a run and a refused key, keeping what pi prints after the error", async () => {
		const root = checkout();
		const bin = pi(":");
		await record("pi", { root, bin, agentDir: tmp(), home: "/home/someone" });
		const files = committed(root, "pi");
		expect(Object.keys(files)).toEqual([
			"9.9.9/error-401.jsonl",
			"9.9.9/run.jsonl",
		]);
		expect(files["9.9.9/error-401.jsonl"]).toEndWith(
			`after the error\n${JSON.stringify(settled)}\n`,
		);
	});

	test("ids, timestamps, signatures and usage figures become stand-ins, equal ids alike", async () => {
		const root = checkout();
		const first = "8c1f0e52-1b7a-4c55-9a3e-2f9d4b6a7c10";
		const second = "d2a94b17-6e3c-4f08-8b21-5c7e9a1f3d44";
		const line = {
			type: "x",
			uuid: first,
			session_id: second,
			note: `${first} at 2026-05-06T07:08:09.123Z`,
			wire: { toolu_01UeGA22j4hkbx3eetHVymRq: 1 },
			tool_use_id: "toolu_01UeGA22j4hkbx3eetHVymRq",
			call: { toolCallId: "call_1|item-2" },
			signature: "EoIECuQB",
			written_at: "2026-05-06T07:08:09Z",
			resetsAt: 1798116000,
			timestamp: 1797940242884,
			utilization: 0.47,
			usageScopes: { others: { "264d05e766ec": 1 } },
		};
		await recordClaude(root, claude({ ran: [line, DONE] }));
		const [seen = ""] = (
			committed(root, "claude")["9.9.9/run.jsonl"] ?? ""
		).split("\n");
		const out = JSON.parse(seen);
		expect(out.uuid).toBe("00000000-0000-4000-8000-000000000001");
		expect(out.session_id).toBe("00000000-0000-4000-8000-000000000002");
		expect(out.note).toBe(`${out.uuid} at 2026-01-01T00:00:00.000Z`);
		expect(Object.keys(out.wire)).toEqual([out.tool_use_id]);
		expect(out.tool_use_id).toMatch(/^toolu_0+3$/);
		expect(out.call.toolCallId).toBe("call_000000000000000000000004|id-5");
		expect(out).toMatchObject({
			signature: "signature",
			written_at: "2026-01-01T00:00:00.000Z",
			resetsAt: 1767225600,
			timestamp: 1767225600000,
			utilization: 0,
		});
		expect(out.usageScopes).toEqual({});
	});

	test("a host path of the harness install is replaced", async () => {
		const root = checkout();
		const bin = claude({ after: 'echo "docs in $(dirname "$0")/docs"' });
		await recordClaude(root, bin);
		expect(committed(root, "claude")["9.9.9/run.jsonl"]).toContain(
			"docs in /opt/claude/docs\n",
		);
	});

	test.each([
		["the home path", { type: "x", cwd: "/home/someone/code" }, "tok-12345678"],
		["a short credential", { type: "x", text: "key is q7z" }, "q7z"],
	])(
		"a recording that still holds %s is refused by name",
		async (_, line, token) => {
			const root = checkout();
			const before = committed(root, "claude");
			await expect(
				recordClaude(root, claude({ ran: [line, DONE] }), token),
			).rejects.toThrow(/run\.jsonl still holds/);
			expect(committed(root, "claude")).toEqual(before);
		},
	);

	test("a recording that holds the account's own home path is refused, whatever HOME is", () => {
		const line = { type: "x", cwd: join(userInfo().homedir, "code") };
		const bin = claude({ ran: [line, DONE] });
		const { run } = recordInTemp("claude", checkout(), bin, {
			token: TOKEN,
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr.toString()).toContain("run.jsonl still holds");
	});

	test("a failed run keeps its recordings in the folder it is given", async () => {
		const kept = join(tmp(), "kept");
		const bin = claude({ refused: [DONE] });
		await expect(
			record("claude", { root: checkout(), bin, token: TOKEN, kept }),
		).rejects.toThrow(kept);
		expect(readdirSync(kept)).toContain("run.jsonl");
	});

	test("a recording that holds a short key pi's login held before the run is refused by name", async () => {
		const agentDir = tmp();
		writeFileSync(
			join(agentDir, "auth.json"),
			'{"openai":{"type":"api_key","key":"q7z"}}',
		);
		const bin = standIn(
			"pi",
			`echo '{}' > "$PI_CODING_AGENT_DIR/auth.json"
${print(
	{ type: "session", version: 3 },
	{ type: "x", text: "key is q7z" },
	{ type: "agent_settled", aborted: false },
)}`,
		);
		await expect(
			record("pi", { root: checkout(), bin, agentDir, home: "/home/someone" }),
		).rejects.toThrow(/run\.jsonl still holds/);
	});

	test.each<[string, Claude, RegExp, string]>([
		[
			"a scenario fails",
			{ ran: [{ ...DONE, is_error: true, result: "quota spent" }] },
			/^run: quota spent/,
			TOKEN,
		],
		[
			"the failed login succeeds",
			{ refused: [DONE] },
			/^error-not-logged-in: \S/,
			TOKEN,
		],
		[
			"the failed login fails for another reason",
			{ refused: [{ ...DONE, is_error: true, result: "quota spent" }] },
			/^error-not-logged-in: quota spent/,
			TOKEN,
		],
		[
			"no compaction is reported",
			{ compacted: [DONE] },
			/^compaction: .*compact_boundary/,
			TOKEN,
		],
		[
			"the run that fills the session fails",
			{ filled: [{ ...DONE, is_error: true, result: "quota spent" }] },
			/^compaction: quota spent/,
			TOKEN,
		],
		["the token is unset", {}, /^run: CLAUDE_CODE_OAUTH_TOKEN is not set/, ""],
	])(
		"when %s, the refusal names it, keeps the recordings aside and leaves the fixtures",
		async (_, behaviour, message, token) => {
			const root = checkout();
			const before = committed(root, "claude");
			const error = await recordClaude(root, claude(behaviour), token).then(
				() => new Error("recorded"),
				(e: Error) => e,
			);
			expect(error.message).toMatch(message);
			const kept = /kept in (\S+)/.exec(error.message)?.[1] ?? "";
			dirs.push(kept);
			expect(readdirSync(kept)).toContain("run.jsonl");
			expect(committed(root, "claude")).toEqual(before);
		},
	);

	test.each([
		[
			"in a field that scrubbing replaces",
			{ ran: [{ type: "x", signature: "q7z" }, DONE] },
		],
		[
			"that scrubbing unescapes",
			{ after: `printf '%s\\n' '{"text":"key is \\u00717z"}'` },
		],
	])(
		"a recording with a credential %s is neither published nor kept",
		(_, behaviour) => {
			const token = "q7z";
			const root = checkout();
			const before = committed(root, "claude");
			const { run, scratch } = recordInTemp("claude", root, claude(behaviour), {
				token,
			});
			expect(run.exitCode).not.toBe(0);
			expect(committed(root, "claude")).toEqual(before);
			const files = new Bun.Glob("**/*").scanSync({ cwd: scratch, dot: true });
			const copies = [...files].filter((file) =>
				readFileSync(join(scratch, file), "utf8").includes(token),
			);
			expect(copies).toEqual([]);
			expect(run.stderr.toString()).not.toContain("kept in");
		},
	);

	test.each([
		["recording", print({ type: "x", text: "fresh-pi-access" })],
		["failure reason", "printf '%s\\n' fresh-pi-access >&2\nexit 1"],
	])(
		"a refreshed pi login in the %s is refused without disclosing it",
		(_, output) => {
			const root = checkout();
			const agentDir = tmp();
			writeFileSync(
				join(agentDir, "auth.json"),
				'{"github-copilot":{"type":"oauth","access":"old-pi-access","refresh":"pi-refresh"}}',
			);
			const bin = pi(
				`printf '%s\\n' '{"github-copilot":{"type":"oauth","access":"fresh-pi-access","refresh":"pi-refresh"}}' > "$PI_CODING_AGENT_DIR/auth.json"\n${output}`,
			);
			const before = committed(root, "pi");
			const { run } = recordInTemp("pi", root, bin, { agentDir });
			expect(run.exitCode).not.toBe(0);
			expect(`${run.stdout}${run.stderr}`).not.toContain("fresh-pi-access");
			expect(committed(root, "pi")).toEqual(before);
		},
	);

	test("a refused recording says what it still holds, and where the recordings are when they are kept", async () => {
		const drawn = (name: string, line: (scratch: string) => object) => {
			const scratch = tmp();
			const bin = claude({ ran: [line(scratch), DONE] });
			// Short, since the sandbox masks a longer token before the recorder sees it.
			const options = { token: "q7z", kept: "recordings", scratch };
			const { run } = recordInTemp("claude", checkout(), bin, options);
			const shown = `${run.stdout}${run.stderr}`.trimEnd();
			return { name, columns: 80, shown };
		};
		await transcript(
			new URL("./transcripts/record-fixtures.txt", import.meta.url),
			[
				drawn(
					"just record-fixtures claude, a recording holds the token",
					() => ({
						type: "x",
						text: "key is q7z",
					}),
				),
				drawn(
					"just record-fixtures claude, a recording holds the home path",
					(scratch) => ({ type: "x", cwd: scratch }),
				),
			],
		);
	});

	test("claude's version check runs without host files or the Claude token", () => {
		const root = checkout();
		const hostOnly = join(tmp(), "host-only");
		writeFileSync(hostOnly, "host");
		const bin = claude({
			probe: `if [ -e '${hostOnly}' ] || [ "\${CLAUDE_CODE_OAUTH_TOKEN+x}" ]; then
printf '%s\\n' 1.2.3
exit 0
fi`,
		});
		const { run } = recordInTemp("claude", root, bin, { token: TOKEN });
		expect(run.exitCode).toBe(0);
		expect(committed(root, "claude")["9.9.9/run.jsonl"]).toBeDefined();
	});

	test("an installed version other than the pin is refused before any run", async () => {
		const root = checkout();
		const ran = join(tmp(), "ran");
		const bin = standIn("claude", `touch ${ran}`, "1.2.3");
		await expect(recordClaude(root, bin)).rejects.toThrow(/1\.2\.3.*9\.9\.9/);
		expect(await Bun.file(ran).exists()).toBe(false);
	});

	test("a harness other than claude or pi exits non-zero, naming both", () => {
		const run = Bun.spawnSync([
			"bun",
			join(import.meta.dir, "record-fixtures.ts"),
			"agy",
		]);
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr.toString()).toContain("claude or pi");
	});
});
