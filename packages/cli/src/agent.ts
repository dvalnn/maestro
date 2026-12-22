import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closest } from "@maestro/core";
import { ConfigError } from "@maestro/core/config";
import { type HostSetup, hostSetup } from "@maestro/core/host";
import {
	extrasFindings,
	findProfile,
	HOST_NAME,
	heldNames,
	type Inspection,
	inspectProfile,
	isSettled,
	keepWindow,
	type ProbeReport,
	type Profile,
	type ProfileRoot,
	probe,
	probeRequest,
	probeSections,
	profileRoot,
	profileSections,
	resolveUnsettled,
	SandboxUnavailable,
	type SeatedAgent,
	type Section,
	type SectionRow,
	type SectionsView,
	seatedAgents,
	sourceWords,
	type Unsettled,
	unsetKeys,
	unsetOf,
	windowOf,
} from "@maestro/host-repo";
import {
	type AgentEnvironment,
	type EnvironmentCheck,
	environmentChecks,
	faultCount,
} from "@maestro/host-repo/harness";
import { messageOf } from "@maestro/ir";
import { wrapText } from "@maestro/render-text/live";
import {
	COMMON,
	type Command,
	colorOf,
	type Deps,
	isSet,
	type Options,
	only,
	parse,
	splitFirst,
	type Values,
} from "./command";
import { builtinHarnesses } from "./hosts";
import {
	CliError,
	EXIT,
	jsonOf,
	orAbsent,
	paint,
	table,
	usageError,
} from "./output";
import { prepare, presetHint } from "./prepare";
import { openSession, overridesOf, type Session, setupOf } from "./session";

const AGENT_OPTIONS: Options = COMMON;

const FIX =
	"Run 'maestro agent ls', 'maestro agent show <profile>', or 'maestro agent probe <profile>'";
const NAME_PROFILE = "Name one as 'maestro agent ls' lists it";
const NAME_AGENT_NODE =
	"Name an agent node, as 'maestro compose <composition>' lists them";
const NAME_COMPOSITION = "Name it by file path or <pack>.<composition>";

const INDENT = "  ";

type Request =
	| { action: "ls" }
	| { action: "show"; name: string }
	| { action: "probe"; name: string }
	| { action: "prompt"; target: string; node: string };

type Listed = {
	name: string;
	root: ProfileRoot;
	dir: string;
	shadowsPack: boolean;
	harness?: string;
	model?: string;
	faults: string[];
};

type Setup = Pick<HostSetup, "layers" | "roots">;

function lsRequest(rest: readonly string[]): Request {
	if (rest.length > 0)
		throw usageError(
			`agent ls takes no profile, got ${rest.length}`,
			"Run 'maestro agent show <profile>' for one profile",
		);
	return { action: "ls" };
}

function showRequest(rest: readonly string[]): Request {
	return {
		action: "show",
		name: only(rest, "profile", NAME_PROFILE, "show"),
	};
}

function probeRequestOf(rest: readonly string[]): Request {
	return {
		action: "probe",
		name: only(rest, "profile", NAME_PROFILE, "probe"),
	};
}

function promptRequest(rest: readonly string[]): Request {
	const [target, node, ...more] = rest;
	if (target === undefined)
		throw usageError(
			"maestro agent prompt needs a composition",
			NAME_COMPOSITION,
		);
	if (node === undefined)
		throw usageError("maestro agent prompt needs a node", NAME_AGENT_NODE);
	if (more.length)
		throw usageError(
			`agent prompt takes a composition and a node, got ${rest.length} arguments`,
			NAME_AGENT_NODE,
		);
	return { action: "prompt", target, node };
}

function requestOf(positionals: readonly string[]): Request {
	const [action, ...rest] = positionals;
	if (action === "ls") return lsRequest(rest);
	if (action === "show") return showRequest(rest);
	if (action === "probe") return probeRequestOf(rest);
	if (action === "prompt") return promptRequest(rest);
	throw usageError(
		`expected ls, show, probe or prompt, got ${action === undefined ? "nothing" : `'${action}'`}`,
		FIX,
	);
}

const MARK_STYLE = { "✓": "green", "✗": "red", "?": "dim" } as const;

// A row's key column, so its value starts at column 15 under a section header of the same width.
const KEY_WIDTH = 12;
const HEAD_WIDTH = INDENT.length + KEY_WIDTH;
const KEY_GAP = "  ";
const LINE_WIDTH = 80;

function rowLines(r: SectionRow, color: boolean): string[] {
	const key = paint("dim", `${r.key}${KEY_GAP}`.padEnd(KEY_WIDTH), color);
	const source =
		r.source === undefined ? "" : `  ${paint("dim", `[${r.source}]`, color)}`;
	const lead = r.mark ? `${paint(MARK_STYLE[r.mark], r.mark, color)} ` : INDENT;
	const faults = (r.faults ?? [])
		.flatMap((f) => wrapText(f, LINE_WIDTH - HEAD_WIDTH))
		.map((l) => `${" ".repeat(HEAD_WIDTH)}${paint("red", l, color)}`);
	return [`${lead}${key}${r.value}${source}`, ...faults];
}

function sectionLines(s: Section, color: boolean): string[] {
	const title = paint(
		"bold",
		s.value === undefined ? s.title : s.title.padEnd(HEAD_WIDTH),
		color,
	);
	const source =
		s.source === undefined ? "" : `  ${paint("dim", `[${s.source}]`, color)}`;
	return [
		`${title}${s.value ?? ""}${source}`,
		...s.rows.flatMap((r) => rowLines(r, color)),
		...(s.foot ?? []).map((f) =>
			f.dim ? paint("dim", f.text, color) : f.text,
		),
	];
}

const sectionsText = (sections: readonly Section[], color: boolean) =>
	sections.map((s) => sectionLines(s, color).join("\n")).join("\n\n");

async function showText(
	s: Inspection,
	view: SectionsView,
	report: ProbeReport | undefined,
	color: boolean,
): Promise<string> {
	return sectionsText(
		report
			? await probeSections(s, view, report)
			: await profileSections(s, view),
		color,
	);
}

const FAULT_SEPARATOR = "; ";

async function listedOf(name: string, setup: Setup): Promise<Listed[]> {
	const found = await findProfile(name, setup.roots);
	if (!found) return [];
	const { roots } = setup;
	const base = {
		name,
		root: profileRoot(found.dir, roots),
		dir: found.dir,
		shadowsPack: found.shadows.some((d) => profileRoot(d, roots) === "pack"),
	};
	try {
		const { harness, model } = (await resolveUnsettled(name, setup)).fields
			.runtime;
		return [{ ...base, harness, model, faults: [] }];
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		return [{ ...base, faults: error.diagnostics.map((d) => d.message) }];
	}
}

const shownFault = (name: string, fault: string) => {
	const lead = `profile ${name}: `;
	return fault.startsWith(lead) ? fault.slice(lead.length) : fault;
};

function lsText(listed: readonly Listed[], color: boolean): string {
	const header = ["profile", "harness", "model", "from"];
	const rows = listed.map((l) => [
		l.name,
		orAbsent(l.harness, color),
		orAbsent(l.model, color),
		l.root,
		l.shadowsPack ? paint("dim", "[shadows pack]", color) : "",
	]);
	const [top = "", ...lines] = table([header, ...rows], color).split("\n");
	return [
		top,
		...lines.flatMap((line, i) => {
			const row = listed[i];
			if (!row?.faults.length) return [line];
			const faults = row.faults.map((f) => shownFault(row.name, f));
			return [
				line,
				`${INDENT}${paint("red", faults.join(FAULT_SEPARATOR), color)}`,
			];
		}),
	].join("\n");
}

const listedJson = ({ faults, ...row }: Listed) =>
	faults.length ? { ...row, error: faults.join(FAULT_SEPARATOR) } : row;

async function ls(setup: Setup, deps: Deps, values: Values): Promise<number> {
	const held = await heldNames(setup.roots);
	const listed = (
		await Promise.all(held.map((n) => listedOf(n, setup)))
	).flat();
	if (isSet(values, "json"))
		deps.stdout(jsonOf({ profiles: listed.map(listedJson) }, deps));
	else if (listed.length) {
		deps.stdout(lsText(listed, colorOf(deps, values).out));
	} else
		deps.stderr(
			"no profile in any profile root\nCreate .maestro/profiles/<name>/profile.yaml, or install a pack that ships one",
		);
	return EXIT.ok;
}

function repoSetupOf(session: Session) {
	const host = session.deps.hosts.find((h) => h.name === HOST_NAME);
	return host && setupOf(session, host);
}

// The rest of pre-flight is not run: its context check refuses a window none is known for, which the probe finds.
function probeTarget(profile: Profile, session: Session) {
	const { runtime } = profile.fields;
	const harnesses = builtinHarnesses(session.deps.env);
	const harness = harnesses.find((h) => h.name === runtime.harness);
	const setup = repoSetupOf(session);
	if (!harness || !setup)
		throw usageError(
			`harness '${runtime.harness}' is not loaded`,
			`Set 'profiles.${profile.name}.runtime.harness' to one of: ${harnesses.map((h) => h.name).join(", ")}`,
		);
	const [finding] = extrasFindings(profile, harnesses, setup);
	if (finding)
		throw new CliError(
			[finding.message, finding.hint].filter(Boolean).join("\n"),
		);
	return { harness, setup };
}

// The window the model reports is kept for pre-flight.
async function probed(
	profile: Profile,
	session: Session,
): Promise<ProbeReport> {
	const { deps } = session;
	const { runtime } = profile.fields;
	const { harness, setup } = probeTarget(profile, session);
	deps.stderr(`probing ${runtime.harness} for ${profile.name}…`);
	const scratch = await mkdtemp(join(tmpdir(), "maestro-probe-"));
	try {
		const req = probeRequest(profile, setup, scratch);
		const { observed, window } = await probe(harness, req);
		if (window !== undefined) keepWindow(setup.store, runtime, window);
		return observed ? { observed } : {};
	} catch (error) {
		if (error instanceof CliError) throw error;
		if (error instanceof SandboxUnavailable)
			throw new CliError(`probe of ${profile.name} failed: ${error.message}`);
		throw new CliError(
			`probe of ${profile.name} failed: ${messageOf(error)}\nRun the profile once, or check ${runtime.harness}'s login`,
		);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

const checksOf = (declared: AgentEnvironment | null, report?: ProbeReport) =>
	declared && report ? environmentChecks(declared, report.observed ?? {}) : [];

const environmentJson = (
	declared: AgentEnvironment | null,
	checks: readonly EnvironmentCheck[],
	report?: ProbeReport,
) =>
	report
		? { declared, observed: report.observed ?? null, checks }
		: { declared };

const fieldWords = (fields: readonly string[]) => fields.join(" and ");

async function unsetFix(
	session: Session,
	name: string,
	fields: readonly string[],
): Promise<string> {
	return (
		(await presetHint(session, unsetKeys(name, fields))) ??
		`Set profiles.${name}.runtime${fields.length === 1 ? `.${fields[0]}` : ""} in .maestro/config.yaml`
	);
}

const SHELL_SAFE = /^[\w@%+=:,./-]+$/;
const quoted = (text: string) =>
	SHELL_SAFE.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

function probeCommand(name: string, values: Values): string {
	const { presets, config } = overridesOf(values);
	return [
		"maestro agent probe",
		name,
		...(presets ?? []).map((p) => `--preset ${quoted(p)}`),
		...(config ?? []).map((c) => `-c ${quoted(c)}`),
	].join(" ");
}

const declaredEnvironments = ({ env }: Deps) =>
	new Map(
		builtinHarnesses(env).flatMap(
			({ name, environment }): [string, AgentEnvironment][] =>
				environment ? [[name, environment]] : [],
		),
	);

async function show(
	profile: Unsettled,
	report: ProbeReport | undefined,
	session: Session,
	values: Values,
): Promise<number> {
	const { deps, config } = session;
	const s = inspectProfile(profile, config.roots, declaredEnvironments(deps));
	const store = repoSetupOf(session)?.store;
	const { harness, model } = profile.fields.runtime;
	const window =
		store === undefined || harness === undefined || model === undefined
			? undefined
			: windowOf(store, { harness, model });
	const { declared } = s.environment;
	const checks = checksOf(declared, report);
	const { out: color, err: errColor } = colorOf(deps, values);
	if (isSet(values, "json"))
		deps.stdout(
			jsonOf(
				{
					...s,
					window: window ?? null,
					environment: environmentJson(declared, checks, report),
				},
				deps,
			),
		);
	else
		deps.stdout(
			await showText(
				s,
				{
					roots: config.roots,
					home: deps.env.HOME,
					...(window !== undefined && { window }),
					probeCommand: probeCommand(profile.name, values),
				},
				report,
				color,
			),
		);
	const unset = unsetOf(profile);
	if (unset.length)
		deps.stderr(
			`${fieldWords(unset)} unset\n${INDENT}${paint("dim", await unsetFix(session, profile.name, unset), errColor)}`,
		);
	return faultCount(checks) ? EXIT.failed : EXIT.ok;
}

async function probeProfile(
	name: string,
	setup: Setup,
	session: Session,
	values: Values,
): Promise<number> {
	const profile = await resolveUnsettled(name, setup);
	if (!isSettled(profile))
		throw usageError(
			`profile ${name} leaves ${fieldWords(unsetOf(profile))} unset, so there is nothing to probe`,
			await unsetFix(session, name, unsetOf(profile)),
		);
	return show(profile, await probed(profile, session), session, values);
}

function agentAt(agents: SeatedAgent[], node: string, target: string) {
	const found = agents.find((a) => a.node === node);
	if (found) return found;
	const nodes = agents.map((a) => a.node);
	const near = closest(node, nodes);
	throw usageError(
		`${target} has no agent node '${node}'`,
		near === undefined
			? `Name one of: ${nodes.join(", ") || "none"}`
			: `Did you mean '${near}'?`,
	);
}

async function promptOf(
	request: { target: string; node: string },
	session: Session,
	values: Values,
): Promise<number> {
	const { deps } = session;
	const host = deps.hosts.find((h) => h.name === HOST_NAME);
	if (!host)
		throw new CliError(
			`agent nodes belong to host '${HOST_NAME}', which is not loaded`,
		);
	const reading = { verb: "agent prompt", options: COMMON, examples: true };
	const prepared = await prepare(session, reading, [request.target]);
	const setup = hostSetup(host, prepared.config, session.config.roots);
	const { node, key, binding, prompt } = agentAt(
		seatedAgents(prepared.ir, setup),
		request.node,
		request.target,
	);
	const text = prompt(await resolveUnsettled(binding.profile, setup));
	if (isSet(values, "json")) {
		deps.stdout(
			jsonOf({ node, seat: { key, ...binding }, prompt: text }, deps),
		);
		return EXIT.ok;
	}
	const words = binding.source && sourceWords(binding.source);
	const color = colorOf(deps, values).err;
	deps.stderr(
		`${paint("bold", node, color)} · seat ${key} · ${binding.profile}${words === undefined ? "" : ` ${paint("dim", `[${words}]`, color)}`}`,
	);
	deps.stdout(text);
	return EXIT.ok;
}

export const agent: Command = {
	pages: (args) => splitFirst(AGENT_OPTIONS, args).first === "show",
	usage:
		"agent ls [flags]  (alias: ag)\n       maestro agent show <profile> [flags]\n       maestro agent probe <profile> [flags]\n       maestro agent prompt <composition> <node> [flags]",
	arguments: [
		["<profile>", "A profile, as 'maestro agent ls' lists it"],
		[
			"<composition>",
			"With prompt, the composition the node sits in: a file, or <pack>.<composition>",
		],
		["<node>", "With prompt, an agent node, as 'maestro compose' lists it"],
	],
	options: AGENT_OPTIONS,
	async execute(args, deps) {
		const { values, positionals } = parse(AGENT_OPTIONS, args, FIX);
		const request = requestOf(positionals);
		const session = await openSession(deps, overridesOf(values));
		if (request.action === "prompt") return promptOf(request, session, values);
		const { config } = session;
		const setup = { layers: config.layers, roots: config.roots };
		if (request.action === "probe")
			return probeProfile(request.name, setup, session, values);
		if (request.action === "show")
			return show(
				await resolveUnsettled(request.name, setup),
				undefined,
				session,
				values,
			);
		return ls(setup, deps, values);
	},
};
