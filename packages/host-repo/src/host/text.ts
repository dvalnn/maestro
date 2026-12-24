import type { HostText } from "@maestro/core/host";
import { AGENT_OUT_PORTS } from "@maestro/host-repo-sdk/call";
import {
	compact,
	type Enrichment,
	type HostEvent,
	isPlainObject,
} from "@maestro/ir";
import { type EnvironmentCheck, isMark, METRIC } from "../harness/types";
import { REPORT_FIELDS, type Report } from "./frame";
import { lastLine } from "./run-lines";

const PREPARE_KIND = "prepare";

const stringOf = (value: unknown) =>
	typeof value === "string" && value !== "" ? value : undefined;

type Wording = { word: string; detail: string };

const SEP = " · ";
const RETURN_CODE = { ok: "ok", error: "error" } as const;

function prepareWording(event: HostEvent): Wording | undefined {
	const { line, of, run, ended, tail } = event;
	if (typeof line !== "number" || typeof run !== "string") return undefined;
	const total = typeof of === "number" ? `/${of}` : "";
	const shown =
		typeof ended === "string"
			? (lastLine([typeof tail === "string" ? tail : ""]) ?? ended)
			: run;
	return { word: PREPARE_KIND, detail: `${line}${total}: ${shown}` };
}

function toolWording({ name, input }: HostEvent): Wording | undefined {
	if (typeof name !== "string") return undefined;
	const detail =
		input === undefined ? name : `${name} ${JSON.stringify(input)}`;
	return { word: "tool", detail };
}

function usageWording({ metrics }: HostEvent): Wording | undefined {
	if (typeof metrics !== "object" || metrics === null) return undefined;
	const counts = new Map(Object.entries(metrics));
	const amount = (name: string) => {
		const value = counts.get(name);
		return typeof value === "number" ? value : 0;
	};
	const count = (name: string) => compact(amount(name));
	const cache = compact(
		amount(METRIC.tokensCacheRead) + amount(METRIC.tokensCacheWrite),
	);
	return {
		word: "usage",
		detail: [
			`in ${count(METRIC.tokensIn)}`,
			`out ${count(METRIC.tokensOut)}`,
			`cache ${cache}`,
		].join(SEP),
	};
}

function resultWording({ bytes, error }: HostEvent): Wording | undefined {
	if (typeof bytes !== "number") return undefined;
	const code =
		typeof error === "boolean"
			? [error ? RETURN_CODE.error : RETURN_CODE.ok]
			: [];
	return { word: "result", detail: [String(bytes), ...code].join(SEP) };
}

function contextWording(event: HostEvent): Wording | undefined {
	const { used } = event;
	if (typeof used !== "number") return undefined;
	const usage = usageWording(event);
	return {
		word: "context",
		detail:
			usage === undefined
				? compact(used)
				: [compact(used), usage.detail].join(SEP),
	};
}

function environmentWording({ tools }: HostEvent): Wording | undefined {
	return Array.isArray(tools)
		? { word: "environment", detail: `${tools.length} tools` }
		: undefined;
}

const WORDINGS: ReadonlyMap<
	unknown,
	(event: HostEvent) => Wording | undefined
> = new Map([
	[PREPARE_KIND, prepareWording],
	["tool", toolWording],
	["tool_result", resultWording],
	["usage", usageWording],
	["context", contextWording],
	["environment", environmentWording],
]);

const progress = (event: HostEvent) => WORDINGS.get(event.kind)?.(event);

function actor(enrichment: Enrichment): string | undefined {
	const harness = stringOf(enrichment.harness);
	const model = stringOf(enrichment.model);
	if (harness === undefined || model === undefined) return undefined;
	const thinking = stringOf(enrichment.thinking);
	return [
		harness,
		model.slice(model.lastIndexOf("/") + 1),
		...(thinking === undefined ? [] : [thinking]),
	].join(SEP);
}

function actorFields(
	enrichment: Enrichment,
): Record<string, string> | undefined {
	const harness = stringOf(enrichment.harness);
	if (harness === undefined) return undefined;
	const { profile } = enrichment;
	const fields = {
		harness,
		model: stringOf(enrichment.model),
		thinking: stringOf(enrichment.thinking),
		profile: isPlainObject(profile) ? stringOf(profile.name) : undefined,
	};
	return Object.fromEntries(
		Object.entries(fields).flatMap(([key, value]) =>
			value === undefined ? [] : [[key, value]],
		),
	);
}

const NOTED = {
	obstacles: "Obstacles",
	lessons: "Lessons",
	sightings: "Sightings",
} as const;

const noteLine = (item: unknown) =>
	isPlainObject(item)
		? [item.path, item.cites, item.text].map(String).join(SEP)
		: String(item);

/** What an agent's run rested on, as its enrichment holds it under `ranOn`. A fact not known is left out. */
export type RanOn = {
	/** The model that gave the latest answer. */
	model?: string;
	harnessVersion?: string;
	maestroVersion?: string;
};

const NOT_KNOWN = "not known";

// Undefined for a record that names no harness, so no agent ran.
function ranOnOf({ harness, ranOn }: Enrichment) {
	if (stringOf(harness) === undefined) return undefined;
	const facts = isPlainObject(ranOn) ? ranOn : {};
	return {
		model: stringOf(facts.model) ?? null,
		harnessVersion: stringOf(facts.harnessVersion) ?? null,
		maestroVersion: stringOf(facts.maestroVersion) ?? null,
	};
}

function detailLines(enrichment: Enrichment): Record<string, string> {
	const ranOn = ranOnOf(enrichment);
	if (ranOn === undefined) return {};
	return {
		"answering model": ranOn.model ?? NOT_KNOWN,
		"harness version": ranOn.harnessVersion ?? NOT_KNOWN,
		"maestro version": ranOn.maestroVersion ?? NOT_KNOWN,
	};
}

type StoredCheck = Omit<EnvironmentCheck, "part"> & { part: string };

const storedCheck = (value: unknown): StoredCheck[] =>
	isPlainObject(value) &&
	typeof value.part === "string" &&
	isMark(value.mark) &&
	Array.isArray(value.faults) &&
	value.faults.every((f) => typeof f === "string")
		? [{ part: value.part, mark: value.mark, faults: value.faults }]
		: [];

// The checks of an agent's latest environment report its enrichment holds, less any malformed; none for an older
// record.
const checksOf = ({ environment }: Enrichment): StoredCheck[] =>
	Array.isArray(environment) ? environment.flatMap(storedCheck) : [];

// The report an agent's enrichment holds, if any; a report as text, from an older record, reads as its `summary`.
function envelopeOf({ report }: Enrichment): Report | undefined {
	if (typeof report === "string") return { summary: report };
	return typeof report === "object" && report !== null
		? (report as Report)
		: undefined;
}

function details(enrichment: Enrichment): Record<string, unknown> {
	const id = stringOf(enrichment.session);
	const dir = stringOf(enrichment.sessionDir);
	const faulty = checksOf(enrichment).filter(({ faults }) => faults.length);
	const ranOn = ranOnOf(enrichment);
	return {
		...(id !== undefined && dir !== undefined && { session: { id, dir } }),
		...(ranOn && { ranOn }),
		...(Array.isArray(enrichment.environment) && {
			environment: {
				faults: Object.fromEntries(faulty.map((c) => [c.part, c.faults])),
			},
		}),
	};
}

const summaryOf = (enrichment: Enrichment) =>
	stringOf(envelopeOf(enrichment)?.summary);

const FRESH = "Fresh session";

function notes(enrichment: Enrichment): Record<string, string[]> {
	const lists = new Map(Object.entries(envelopeOf(enrichment) ?? {}));
	const faults = checksOf(enrichment).flatMap(({ part, faults }) =>
		faults.map((fault) => `${part}: ${fault}`),
	);
	const fresh = stringOf(enrichment.encoreFresh);
	return Object.fromEntries([
		...Object.entries(NOTED).flatMap(([field, heading]) => {
			const list = lists.get(field);
			return Array.isArray(list) && list.length
				? [[heading, list.map(noteLine)]]
				: [];
		}),
		...(faults.length ? [["Environment", faults]] : []),
		...(fresh === undefined ? [] : [[FRESH, [fresh]]]),
	]);
}

export const repoText: HostText = {
	progress,
	actor,
	notes,
	report: envelopeOf,
	actorFields,
	details,
	detailLines,
	summary: summaryOf,
	bookkeeping: AGENT_OUT_PORTS,
	reportFields: REPORT_FIELDS,
};
