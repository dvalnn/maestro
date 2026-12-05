// The tick unit's ExecStopPost: counts consecutive failed ticks, the shell prelude's included, and alerts on the third
// (docs/agents/factory.md, Rules, Policy: Halt).
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { forge, loadEnvFile, type Send } from "../../.maestro/forge";
import { type Deps, HALT, halt, message } from "./tick";

export const NOTIFY_KEY = "MAESTRO_TM_NOTIFY_URL";
/** The failed tick in a row that alerts, once until a success resets the count. */
export const THRESHOLD = 3;
const OUTPUT_LINES = 10;
const EXIT_FAILED = 1;
/** Bounds each request, so a dropped connection cannot outlast systemd's stop timeout. */
const TIMEOUT_MS = 20_000;

export type Failing = {
	/** The count of failed ticks in a row. */
	count: { get: () => number; set: (n: number) => void; clear: () => void };
	/** The output of the tick that just ended. */
	journal: () => Promise<string>;
	/** Whether a halt issue is open. */
	halted: () => Promise<boolean>;
	/** Files the halt issue. */
	halt: (title: string, detail: string) => Promise<void>;
	/** Pushes `text` where the owner sees it; throws when it cannot. */
	notify: (text: string) => Promise<void>;
	say: (line: string) => void;
};

/**
 * Records the outcome of a tick, `success` being systemd's `$SERVICE_RESULT` of a clean exit. From the third failure in
 * a row, a tick files a halt issue naming the error unless one is open. When the forge throws, every third failure
 * notifies instead.
 * @throws Error when the notification fails.
 */
export async function failing(deps: Failing, result: string): Promise<void> {
	if (result === "success") return deps.count.clear();
	const count = deps.count.get() + 1;
	deps.count.set(count);
	if (count < THRESHOLD) return;
	const title = `${THRESHOLD} ticks failed in a row`;
	const error = lastLines(await deps.journal());
	try {
		if (await deps.halted()) return;
		await deps.halt(title, error);
	} catch (cause) {
		deps.say(`cannot file the halt issue: ${message(cause)}`);
		if (count % THRESHOLD === 0) await deps.notify(`${title}: ${error}`);
	}
}

const lastLines = (text: string) =>
	text.trimEnd().split("\n").slice(-OUTPUT_LINES).join("\n");

/**
 * The notifier of the URL `NOTIFY_KEY` holds in `env`: it POSTs the text as a plain body, as an ntfy topic takes it.
 * With no URL it only logs.
 */
export function notifier(
	env: NodeJS.ProcessEnv,
	say: Failing["say"],
	send: typeof fetch = fetch,
): Failing["notify"] {
	const url = env[NOTIFY_KEY];
	return async (text) => {
		if (!url)
			return say(`${NOTIFY_KEY} is not set, so nobody was told: ${text}`);
		const response = await send(url, {
			method: "POST",
			body: text,
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!response.ok)
			throw new Error(`${NOTIFY_KEY} answered ${response.status}`);
	};
}

/** The counter file in `dir`; a missing or unreadable one counts 0. */
function countIn(dir: string): Failing["count"] {
	const file = join(dir, "failures");
	return {
		get: () => (existsSync(file) ? Number(readFileSync(file, "utf8")) || 0 : 0),
		set: (n) => writeFileSync(file, String(n)),
		clear: () => rmSync(file, { force: true }),
	};
}

/** The journal lines of systemd invocation `id`. */
async function journalOf(id: string): Promise<string> {
	const run = Bun.spawn(
		["journalctl", "--user", `_SYSTEMD_INVOCATION_ID=${id}`, "-o", "cat"],
		{ stdout: "pipe", stderr: "inherit" },
	);
	const [out, code] = await Promise.all([
		new Response(run.stdout).text(),
		run.exited,
	]);
	return code === 0
		? out
		: `journalctl failed (exit ${code}); see journalctl --user -u maestro-factory`;
}

if (import.meta.main) {
	try {
		loadEnvFile();
		const { XDG_RUNTIME_DIR, INVOCATION_ID, SERVICE_RESULT } = process.env;
		if (!XDG_RUNTIME_DIR || !INVOCATION_ID || !SERVICE_RESULT)
			throw new Error(
				"XDG_RUNTIME_DIR, INVOCATION_ID or SERVICE_RESULT is not set\nRun it as the unit's ExecStopPost",
			);
		const dir = join(XDG_RUNTIME_DIR, "maestro-factory");
		mkdirSync(dir, { recursive: true });
		const say = console.error;
		const timed: Send = (url, init) =>
			fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
		const deps: Pick<Deps, "forge" | "say"> = {
			forge: forge(process.env, timed),
			say,
		};
		await failing(
			{
				count: countIn(dir),
				journal: () => journalOf(INVOCATION_ID),
				halted: async () =>
					(await deps.forge.open({ label: HALT })).some((i) =>
						i.labels.includes(HALT),
					),
				halt: (title, detail) =>
					halt(
						deps,
						title,
						`The last ${THRESHOLD} ticks failed, the third with this output:`,
						detail,
						"Fix the cause, then close this issue. The journal holds the earlier ticks: `journalctl --user -u maestro-factory`.",
					),
				notify: notifier(process.env, say),
				say,
			},
			SERVICE_RESULT,
		);
	} catch (error) {
		console.error(`tour manager: ${message(error)}`);
		process.exit(EXIT_FAILED);
	}
}
