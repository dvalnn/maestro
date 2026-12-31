// `just record-fixtures <harness>`: re-records a harness's fixtures from the pinned release. A real harness spends.
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { claudeHarness } from "@maestro/harness-claude";
import { piCredentials, piHarness } from "@maestro/harness-pi";
import {
	type ContextPolicy,
	type Harness,
	type HarnessEvent,
	type HarnessRequest,
	type HarnessResult,
	isObject,
	resolveBin,
} from "@maestro/host-repo/harness";
import { bubblewrap, type SandboxBackend } from "@maestro/host-repo/sandbox";

export const HARNESSES = ["claude", "pi"] as const;
export type HarnessName = (typeof HARNESSES)[number];

type Options = {
	/** The checkout holding `mise.toml` and the fixtures. */
	root?: string;
	bin?: string;
	/** claude's setup token. */
	token?: string;
	/** pi's config dir, whose login the `run` scenario uses. */
	agentDir?: string;
	/** A path no recording may hold. */
	home?: string;
	/** Where the recordings of a failed run are kept, a path not made yet; defaults to a new temporary folder. */
	kept?: string;
};

type Setup = Pick<Options, "token" | "agentDir"> & {
	bin: string;
	work: string;
	/** Each session's id, by the name its scenarios share. */
	sessions: Map<string, string>;
};

// `refused` carries what the reason of the refused login says.
type End =
	{ kind: "ok" } | { kind: "refused"; reason: RegExp } | { kind: "compacted" };

type Scenario = {
	name: string;
	model: string;
	prompt: string;
	/** Scenarios that name one session resume it. */
	session?: string;
	/** Prompts run first in the session, in order and without `context`, and not recorded. */
	before?: string[];
	context?: ContextPolicy;
	end: End;
	harness(setup: Setup, backend: SandboxBackend): Harness;
};

const claude = (setup: Setup, backend: SandboxBackend) =>
	claudeHarness({ bin: setup.bin, token: setup.token }, backend);

const pi = (setup: Setup, backend: SandboxBackend) =>
	piHarness({ bin: setup.bin, agentDir: setup.agentDir }, backend);

// So the dummy token the claude adapter requires never reaches the harness.
const withoutSecrets = (backend: SandboxBackend): SandboxBackend => ({
	start: (spec) => backend.start({ ...spec, secrets: {} }),
});

function invalidKeyDir(work: string): string {
	const dir = join(work, "invalid-key");
	mkdirSync(dir);
	const auth = {
		openai: { type: "api_key", key: "sk-invalid-00000000000000000000" },
	};
	writeFileSync(join(dir, "auth.json"), JSON.stringify(auth));
	return dir;
}

// About 120,000 tokens, past the least compaction window claude takes and within the model's own.
const FILLER = "The quick brown fox jumps over the lazy dog. ".repeat(6_500);
const PI_PROMPT =
	'Write the word "hi" to hello.txt using the write tool, then reply with exactly: done';
const PI_MODEL = "github-copilot/claude-haiku-4.5";

const SCENARIOS: Record<HarnessName, Scenario[]> = {
	claude: [
		{
			name: "run",
			model: "haiku",
			prompt:
				"Use the Write tool to write the word hello to /out/note.txt. Then reply with exactly: ok",
			end: { kind: "ok" },
			harness: claude,
		},
		{
			name: "session-1",
			model: "haiku",
			prompt: "Reply with the word one only.",
			session: "resumed",
			end: { kind: "ok" },
			harness: claude,
		},
		{
			name: "session-2",
			model: "haiku",
			prompt: "Reply with the word two only.",
			session: "resumed",
			end: { kind: "ok" },
			harness: claude,
		},
		{
			name: "error-not-logged-in",
			model: "haiku",
			prompt: "Reply with ok only.",
			end: { kind: "refused", reason: /claude setup-token/ },
			harness: (setup, backend) =>
				claudeHarness(
					{ bin: setup.bin, token: "dummy" },
					withoutSecrets(backend),
				),
		},
		{
			name: "compaction",
			model: "haiku",
			// Two turns, as claude does not compact a session of one.
			before: [
				`Keep this text in mind, then reply with ok only.\n\n${FILLER}`,
				"Reply with yes only.",
			],
			prompt: "Reply with ok only.",
			context: { strategy: "compact", at: 100_000 },
			end: { kind: "compacted" },
			harness: claude,
		},
	],
	pi: [
		{
			name: "run",
			model: PI_MODEL,
			prompt: PI_PROMPT,
			end: { kind: "ok" },
			harness: pi,
		},
		{
			name: "error-401",
			model: "openai/gpt-5.4-mini",
			prompt: PI_PROMPT,
			end: { kind: "refused", reason: /\b401\b/ },
			harness: (setup, backend) =>
				pi({ ...setup, agentDir: invalidKeyDir(setup.work) }, backend),
		},
	],
};

// Keeps every stdout line, and holds the adapter's kill on a fault so the harness prints until it exits.
function recordingBackend() {
	const lines: string[] = [];
	const backend: SandboxBackend = {
		start(spec) {
			const proc = bubblewrap.start(spec);
			return {
				...proc,
				stdout: (async function* () {
					for await (const line of proc.stdout) {
						lines.push(line);
						yield line;
					}
				})(),
				kill: async () => {},
			};
		},
	};
	return { backend, lines };
}

type Ran = { result: HarnessResult; events: HarnessEvent[] };

async function run(harness: Harness, req: HarnessRequest): Promise<Ran> {
	const running = harness.run(req);
	const events: HarnessEvent[] = [];
	for await (const event of running.events) events.push(event);
	return { result: await running.result, events };
}

function fault({ end }: Scenario, { result, events }: Ran) {
	const reason = result.reason ?? "";
	if (end.kind === "refused") {
		if (result.outcome === "ok") return "ended ok, expected a refused login";
		return end.reason.test(reason) ? undefined : reason;
	}
	if (result.outcome !== "ok") return reason;
	if (end.kind === "compacted" && !events.some((e) => e.kind === "compaction"))
		return "no compaction event, as claude printed no compact_boundary";
}

async function perform(
	name: HarnessName,
	scenario: Scenario,
	setup: Setup,
): Promise<{ lines: string[]; fault?: string }> {
	const dir = (kind: string) => {
		const path = join(setup.work, kind);
		mkdirSync(path, { recursive: true });
		return path;
	};
	const session = scenario.session ?? scenario.name;
	let id = setup.sessions.get(session);
	if (id === undefined) {
		id = crypto.randomUUID();
		setup.sessions.set(session, id);
	}
	const req = {
		runtime: { harness: name, model: scenario.model, thinking: "low" },
		lane: dir(`${scenario.name}-lane`),
		outbox: dir(`${scenario.name}-out`),
		outputs: [],
		session: { dir: dir(`${session}-session`), id },
		context: scenario.context,
	};
	for (const prompt of scenario.before ?? []) {
		const first = scenario.harness(setup, bubblewrap);
		const { result } = await run(first, {
			...req,
			context: undefined,
			prompt,
		});
		if (result.outcome !== "ok") return { lines: [], fault: result.reason };
	}
	const { backend, lines } = recordingBackend();
	const ran = await run(scenario.harness(setup, backend), {
		...req,
		prompt: scenario.prompt,
	});
	return { lines, fault: fault(scenario, ran) };
}

const ID_KEY = /^(id|uuid)$|(_id|Id|_uuid|Uuid)$/;
const SIGNATURE_KEY = /signature$|^encrypted_?content$/i;
const TIME_KEY = /^timestamp$|(_at|At)$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PREFIXED =
	"\\b(?:msg|toolu|req|resp|rs|fc|call|chatcmpl)_[A-Za-z0-9]{16,}";
const ID = new RegExp(`${UUID}|${PREFIXED}`, "g");
const ISO_TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)/g;
const FIXED_TIME = "2026-01-01T00:00:00.000Z";
const FIXED_SECONDS = Date.parse(FIXED_TIME) / 1000;

// A scrubber for one recording: equal ids get one stand-in, which keeps the id's shape.
function scrubber(paths: [from: string, to: string][]) {
	const ids = new Map<string, string>();
	const shaped = (id: string, n: number) => {
		if (new RegExp(`^${UUID}$`).test(id))
			return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
		const prefix = /^[a-z]+_/.exec(id)?.[0];
		return prefix ? `${prefix}${String(n).padStart(24, "0")}` : `id-${n}`;
	};
	const standIn = (id: string) => {
		const known = ids.get(id) ?? shaped(id, ids.size + 1);
		ids.set(id, known);
		return known;
	};
	const text = (value: string) =>
		paths
			.reduce((out, [from, to]) => out.replaceAll(from, to), value)
			.replace(ID, standIn)
			.replace(ISO_TIME, FIXED_TIME);
	const string = (value: string, key: string) => {
		if (SIGNATURE_KEY.test(key)) return "signature";
		if (ID_KEY.test(key)) return value.split("|").map(standIn).join("|");
		return text(value);
	};
	const number = (value: number, key: string) => {
		if (key === "utilization") return 0;
		if (!TIME_KEY.test(key)) return value;
		// Over 1e12 the unit is milliseconds, else seconds.
		return value > 1e12 ? FIXED_SECONDS * 1000 : FIXED_SECONDS;
	};
	const object = (value: Record<string, unknown>): unknown =>
		Object.fromEntries(
			Object.entries(value).map(([key, v]) => [
				text(key),
				key === "usageScopes" ? {} : scrub(v, key),
			]),
		);
	const scrub = (value: unknown, key = ""): unknown => {
		if (typeof value === "string") return string(value, key);
		if (typeof value === "number") return number(value, key);
		if (Array.isArray(value)) return value.map((v) => scrub(v, key));
		if (!isObject(value)) return value;
		// A redacted thinking block's `data` is its signature.
		return object(
			value.type === "redacted_thinking"
				? { ...value, data: "signature" }
				: value,
		);
	};
	return (line: string) => {
		try {
			return JSON.stringify(scrub(JSON.parse(line)));
		} catch {
			return text(line);
		}
	};
}

/** Whether `text` holds any of `needles`, as it is or in the form it takes inside a JSON string. */
export const holds = (text: string, needles: string[]) =>
	needles
		.filter((n) => n !== "")
		.some(
			(n) => text.includes(n) || text.includes(JSON.stringify(n).slice(1, -1)),
		);

/** Each credential in the login of `name`, as it is now. */
export const credentialsOf = (
	name: HarnessName,
	{ token, agentDir }: Pick<Options, "token" | "agentDir">,
): string[] => (name === "pi" ? piCredentials(agentDir) : token ? [token] : []);

/** @throws when `config`, the text of a `mise.toml`, pins no version of `name`. */
export function pinOf(config: string, name: HarnessName): string {
	const parsed: unknown = Bun.TOML.parse(config);
	const tools = isObject(parsed) && isObject(parsed.tools) ? parsed.tools : {};
	const version = tools[name];
	if (typeof version !== "string")
		throw new Error(`mise.toml pins no ${name} version under [tools]`);
	return version;
}

async function checkInstalled(
	name: HarnessName,
	{ bin, work }: Setup,
	version: string,
) {
	const lane = join(work, "version-lane");
	mkdirSync(lane);
	const asked = bubblewrap.start({
		lane,
		argv: [bin, "--version"],
		readOnly: [{ src: dirname(bin) }],
	});
	const lines: string[] = [];
	for await (const line of asked.stdout) lines.push(line);
	const said = [...lines, (await asked.exited).stderr].join("\n");
	const installed = /\d+\.\d+\.\d+[\w.-]*/.exec(said)?.[0] ?? "unknown";
	if (installed !== version)
		throw new Error(
			`installed ${name} is ${installed}, but mise.toml pins ${version}. Run mise install`,
		);
}

class CredentialFound extends Error {}

async function recordScenario(
	name: HarnessName,
	scenario: Scenario,
	setup: Setup,
) {
	// A run can refresh the login, so what it printed may hold the old one or the new.
	const before = credentialsOf(name, setup);
	const { lines, fault } = await perform(name, scenario, setup).catch(
		(e: Error) => ({ lines: [], fault: e.message }),
	);
	const credentials = [...before, ...credentialsOf(name, setup)];
	const scrub = scrubber([
		[dirname(setup.bin), `/opt/${name}`],
		[setup.work, "/tmp/record"],
	]);
	const recording = lines.map((line) => `${scrub(line)}\n`).join("");
	const file = `${scenario.name}.jsonl`;
	if (holds(lines.join("\n"), credentials) || holds(recording, credentials))
		throw new CredentialFound(`${file} still holds a credential`);
	if (holds(fault ?? "", credentials))
		throw new CredentialFound(
			`${scenario.name}: failed for a reason that holds a credential`,
		);
	return { file, recording, fault };
}

async function recordInto(
	kept: string,
	name: HarnessName,
	setup: Setup,
	homes: string[],
) {
	const recordings = new Map<string, string>();
	for (const scenario of SCENARIOS[name]) {
		const ran = await recordScenario(name, scenario, setup);
		const { file, recording, fault } = ran;
		writeFileSync(join(kept, file), recording);
		if (fault !== undefined) throw new Error(`${scenario.name}: ${fault}`);
		if (holds(recording, homes))
			throw new Error(`${file} still holds the home path`);
		recordings.set(file, recording);
	}
	return recordings;
}

/** The fixtures folder of `name`, from the repository root. */
export const fixturesOf = (name: HarnessName) =>
	`packages/harness-${name}/fixtures`;

// Staged beside the folder, so the rename stays on one file system.
function replaceFixtures(
	fixtures: string,
	version: string,
	recordings: Map<string, string>,
) {
	const stage = mkdtempSync(join(dirname(fixtures), ".fixtures-"));
	const next = join(stage, "fixtures");
	mkdirSync(join(next, version), { recursive: true });
	for (const [file, recording] of recordings)
		writeFileSync(join(next, version, file), recording);
	rmSync(fixtures, { recursive: true, force: true });
	renameSync(next, fixtures);
	rmSync(stage, { recursive: true });
}

async function recordKept(
	name: HarnessName,
	setup: Setup,
	{ home, kept = mkdtempSync(join(tmpdir(), `record-${name}-`)) }: Options,
	publish: (recordings: Map<string, string>) => void,
) {
	mkdirSync(kept, { recursive: true });
	// `HOME` may be a private one, so the account's own home counts too.
	const homes = home ? [home] : [homedir(), userInfo().homedir];
	try {
		publish(await recordInto(kept, name, setup, homes));
		rmSync(kept, { recursive: true });
	} catch (error) {
		if (error instanceof CredentialFound) {
			rmSync(kept, { recursive: true });
			throw error;
		}
		const cause = error instanceof Error ? error.message : String(error);
		throw new Error(`${cause}\nThe scrubbed recordings are kept in ${kept}`);
	}
}

/**
 * Records every scenario of `name` and replaces its fixtures folder with one named for the pin.
 * @throws naming the cause, with the fixtures unchanged. The scrubbed recordings are kept, unless one or the cause
 * holds a credential.
 */
export async function record(
	name: HarnessName,
	options: Options = {},
): Promise<void> {
	const root = options.root ?? resolve(import.meta.dir, "..");
	const version = pinOf(readFileSync(join(root, "mise.toml"), "utf8"), name);
	const bin = resolveBin(name, options.bin);
	const work = mkdtempSync(join(tmpdir(), "record-work-"));
	const setup = { ...options, bin, work, sessions: new Map() };
	try {
		await checkInstalled(name, setup, version);
		const fixtures = join(root, fixturesOf(name));
		await recordKept(name, setup, options, (recordings) =>
			replaceFixtures(fixtures, version, recordings),
		);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const [, , asked, kept] = process.argv;
	const name = HARNESSES.find((h) => h === asked);
	if (!name) {
		console.error(
			`record-fixtures takes ${HARNESSES.join(" or ")}, not '${asked ?? ""}'`,
		);
		process.exit(2);
	}
	try {
		await record(name, { token: process.env.CLAUDE_CODE_OAUTH_TOKEN, kept });
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	}
}
