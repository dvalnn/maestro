import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Composed } from "@maestro/core/config";
import type { Host, Roots } from "@maestro/core/host";
import { antigravityHarness } from "@maestro/harness-antigravity";
import { claudeHarness } from "@maestro/harness-claude";
import { piHarness } from "@maestro/harness-pi";
import {
	type AgentRuntime,
	agentRuntimes,
	agentTable,
	HOST_NAME,
	repoHost,
} from "@maestro/host-repo";
import {
	type AgentEnvironment,
	type HarnessRequest,
	isObject,
	OUTBOX,
	placeholder,
	placeholderOutputs,
	type StubStep,
	stubHarness,
} from "@maestro/host-repo/harness";
import type { Plan } from "@maestro/ir";
import { failure, parseDuration, table } from "./output";

const STUB_DELAY = "MAESTRO_STUB_DELAY";
const STUB_ENVIRONMENT = "MAESTRO_STUB_ENVIRONMENT";

const STUB_OUTPUTS = "MAESTRO_STUB_OUTPUTS";
const VERDICT_FILE = "verdict";
const EVENTS_FILE = "events.jsonl";
const FIELD_EXTENSION = ".json";

const STUB_REPORT = { summary: "stub" };
const STUB_REPLY = { report: STUB_REPORT };
const STUB_VERDICT = { outcome: "ok", report: STUB_REPORT };

function scripted(dir: string, req: HarnessRequest, file: string) {
	const instance = req.instance ?? "";
	const nodeId = instance.replace(/\[[^\]]*\]/g, "");
	for (const id of [instance, nodeId]) {
		if (!id) continue;
		const path = join(dir, id, file);
		if (existsSync(path) && statSync(path).isFile())
			return { path, text: readFileSync(path, "utf8") };
	}
	return undefined;
}

function fieldValue(
	dir: string | undefined,
	req: HarnessRequest,
	name: string,
	schema: unknown,
) {
	const file = `${name}${FIELD_EXTENSION}`;
	const clash = req.outputs.find((o) => o.file === file);
	if (clash)
		throw failure(
			`reply field '${name}' and output '${clash.file}' both script '${file}'`,
			`Rename the field or the output`,
		);
	const found = dir ? scripted(dir, req, file) : undefined;
	if (!found) return placeholder(schema);
	try {
		return JSON.parse(found.text);
	} catch {
		throw failure(
			`${STUB_OUTPUTS} file '${found.path}' is not JSON`,
			"Write the field's value as JSON",
		);
	}
}

const withFields = (
	envelope: object,
	req: HarnessRequest,
	dir: string | undefined,
) =>
	JSON.stringify({
		...envelope,
		...Object.fromEntries(
			Object.entries(req.reply ?? {}).map(([name, schema]) => [
				name,
				fieldValue(dir, req, name, schema),
			]),
		),
	});

function scriptedOutputs(dir: string, req: HarnessRequest): StubStep[] {
	if (!existsSync(dir) || !statSync(dir).isDirectory())
		throw failure(
			`${STUB_OUTPUTS} names '${dir}', which is not a directory`,
			`Create it, or unset ${STUB_OUTPUTS}`,
		);
	return placeholderOutputs(req).map((step, i) => {
		const file = req.outputs[i]?.file ?? "";
		const found = scripted(dir, req, file);
		return found === undefined
			? step
			: { write: `${OUTBOX}/${file}`, content: found.text };
	});
}

function scriptedEvents(
	dir: string | undefined,
	req: HarnessRequest,
	delayMs: number | undefined,
): StubStep[] {
	const text = dir ? scripted(dir, req, EVENTS_FILE)?.text : undefined;
	return (text ?? "")
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => {
			let emit: unknown;
			try {
				emit = JSON.parse(line);
			} catch {}
			if (!isObject(emit))
				throw failure(
					`${STUB_OUTPUTS} file '${EVENTS_FILE}' holds '${line}', not a JSON object`,
					"Write one JSON object per line",
				);
			return { emit, delayMs };
		});
}

function scriptedVerdict(dir: string | undefined, req: HarnessRequest) {
	const text = dir ? scripted(dir, req, VERDICT_FILE)?.text.trim() : undefined;
	if (text === undefined || text === "ok") return STUB_VERDICT;
	const reason = /^rejected\s+(\S[\s\S]*)$/.exec(text)?.[1];
	if (reason === undefined)
		throw failure(
			`${STUB_OUTPUTS} file '${VERDICT_FILE}' holds '${text}', not 'ok' or 'rejected <reason>'`,
			`Write it as 'ok' or 'rejected <reason>'`,
		);
	return { outcome: "rejected", report: { ...STUB_REPORT, summary: reason } };
}

// The stub loads nothing: it runs a shell script.
const STUB_DECLARED: AgentEnvironment = {
	tools: [],
	subagents: false,
	skills: [],
	mcp: [],
	hooks: [],
	contextFiles: [],
	compaction: "harness",
};

function stubEnvironment(text: string | undefined): StubStep {
	const { skills, mcp, hooks, contextFiles } = STUB_DECLARED;
	const own = { tools: [], subagents: [], skills, mcp, hooks, contextFiles };
	let over: unknown;
	try {
		over = text ? JSON.parse(text) : {};
	} catch {
		over = undefined;
	}
	if (typeof over !== "object" || over === null || Array.isArray(over))
		throw failure(
			`${STUB_ENVIRONMENT} holds '${text}', not a JSON object`,
			`Set it to an object such as '{"mcp":["github"]}', or unset it`,
		);
	return { emit: { type: "environment", ...own, ...over } };
}

/**
 * The `stub` harness is scripted by `MAESTRO_STUB_DELAY` per turn, `MAESTRO_STUB_OUTPUTS=<dir>` for outputs, verdict,
 * reply fields and events, and `MAESTRO_STUB_ENVIRONMENT=<json>` for the environment it reports.
 */
export const builtinHarnesses = (env: Record<string, string | undefined>) => [
	piHarness({ agentDir: env.PI_CODING_AGENT_DIR || undefined }),
	claudeHarness({ token: env.CLAUDE_CODE_OAUTH_TOKEN }),
	antigravityHarness(),
	{
		...stubHarness((req) => {
			const delay = env[STUB_DELAY];
			const delayMs = delay ? parseDuration(STUB_DELAY, delay) : undefined;
			const outputs = env[STUB_OUTPUTS] || undefined;
			return [
				stubEnvironment(env[STUB_ENVIRONMENT]),
				...scriptedEvents(outputs, req, delayMs),
				...(outputs ? scriptedOutputs(outputs, req) : placeholderOutputs(req)),
				{
					emit: {
						type: "text",
						text: withFields(
							req.verdict ? scriptedVerdict(outputs, req) : STUB_REPLY,
							req,
							outputs,
						),
					},
					delayMs,
				},
			];
		}),
		environment: STUB_DECLARED,
	},
];

export const builtinHosts = (
	env: Record<string, string | undefined>,
): Host[] => [repoHost({ harnesses: builtinHarnesses(env) })];

export async function agentsOf(
	hosts: readonly Host[],
	roots: Roots,
	config: Composed,
	plan: Plan,
): Promise<AgentRuntime[]> {
	const host = hosts.find((h) => h.name === HOST_NAME);
	return host ? agentRuntimes(plan.ir, config, host, roots) : [];
}

export function agentLines(agents: readonly AgentRuntime[]): string {
	return `agents:\n${table(agentTable(agents)).replace(/^/gm, "  ")}`;
}
