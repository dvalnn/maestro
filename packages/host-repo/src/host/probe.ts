import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { HostSetup } from "@maestro/core/host";
import type {
	Harness,
	HarnessEvent,
	HarnessRequest,
	ObservedEnvironment,
} from "../harness/index";
import { attachmentPath, mountedName, type Profile } from "../profile/index";
import { sessionsOf, stage } from "./agent";
import { repoSetup } from "./config";
import { type Run, WORK } from "./frame";
import { pathBinds } from "./run-lines";
import { contextIn } from "./windows";

// The user message of a probe. The harness reports its environment before the model answers it.
const PROBE_PROMPT = "Reply with ok.";

// Mirrors the request `execute` in agent.ts gives an agent, so the probe sees the same environment. A context policy
// that needs a window none is known for is left out, as the probe is what finds it.
export function probeRequest(
	profile: Profile,
	setup: HostSetup,
	scratch: string,
): HarnessRequest {
	const repo = repoSetup(setup);
	const { runtime, instructions, readOnly, context, harnessExtras } =
		profile.fields;
	const policy = contextIn(profile, repo.store);
	const attachments = Object.entries(profile.fields.attachments);
	const made = (name: string) => {
		const dir = join(scratch, name);
		mkdirSync(dir);
		return dir;
	};
	const told: Run = {
		lane: "write",
		checks: [],
		out: [],
		kind: WORK,
		sessions:
			context?.strategy === "handoff" ? sessionsOf(context.max) : undefined,
	};
	return {
		runtime,
		prompt: PROBE_PROMPT,
		lane: made("lane"),
		readOnly: [
			...pathBinds(repo.readOnly, readOnly),
			...attachments.map(([name, a]) => ({
				src: a.path,
				dst: attachmentPath(mountedName(name, a.path)),
			})),
		],
		env: { PATH: repo.path },
		instructions: stage(made("staged"), PROBE_PROMPT, instructions, told),
		outbox: made("out"),
		outputs: [],
		session: { dir: made("session"), id: crypto.randomUUID() },
		...(!("message" in policy) && policy),
		...(harnessExtras !== undefined && { extras: harnessExtras }),
	};
}

const PROBE_TIMEOUT_MS = 60_000;
const MS_PER_S = 1000;

export type Probed = { observed?: ObservedEnvironment; window?: number };

function note(seen: Probed, e: HarnessEvent): boolean {
	if (e.kind === "window") seen.window = e.tokens;
	if (e.kind === "environment") {
		const { kind: _, ...observed } = e;
		seen.observed = observed;
	}
	return seen.observed !== undefined && seen.window !== undefined;
}

export async function probe(
	harness: Harness,
	req: HarnessRequest,
	timeoutMs = PROBE_TIMEOUT_MS,
): Promise<Probed> {
	const run = harness.run(req);
	let late = false;
	const timer = setTimeout(() => {
		late = true;
		void run.cancel();
	}, timeoutMs);
	const seen: Probed = {};
	try {
		for await (const e of run.events)
			if (note(seen, e)) {
				await run.cancel();
				return seen;
			}
		const result = await run.result;
		// The probe's own stop is no failure of the run: it returns what was reported, if anything was.
		if (late && Object.keys(seen).length > 0) return seen;
		if (late)
			throw new Error(`no startup report within ${timeoutMs / MS_PER_S}s`);
		if (result.outcome === "failed")
			throw new Error(result.reason ?? "the harness failed");
		return seen;
	} finally {
		clearTimeout(timer);
	}
}
