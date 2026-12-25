import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import type {
	HostContext,
	HostInstance,
	HostNodeResult,
	NodeKind,
} from "@maestro/core/host";
import type { Inputs } from "@maestro/core/node";
import { CORE_TYPES, MAESTRO_TYPE } from "@maestro/ir";
import {
	CHECK_CONFIG,
	CHECK_KIND,
	type CheckConfig,
	type CheckSpec,
	checkConfig,
	LANE_PORT,
	listed,
	namedCheck,
	requireTarget,
	setupIn,
	type Target,
} from "./config";
import { lanePorts, sandboxed, withLane } from "./lane-input";
import { type Live, liveInstances } from "./live";
import { runLines, type Sandboxed, type Verdict } from "./run-lines";
import { openTarget } from "./store";

const INLINE = "inline";
// The empty directory made under a check node's scratch, outside the lane, bound writable into every line's sandbox
// and named in `MAESTRO_CHECK_OUTPUT`. As the check left it, passed or failed, it is the `output` artifact.
const OUTPUT_DIR = "output";

function checksOf(config: CheckConfig, target: Target): [string, CheckSpec][] {
	const { check } = config;
	if (typeof check === "object") return [[INLINE, check]];
	if (check !== undefined) return [[check, namedCheck(target, check)]];
	if (!Object.keys(target.checks).length)
		throw new Error(
			"config 'target.checks' names no check. Add one, or give the node an inline check",
		);
	return Object.entries(target.checks);
}

function overall(verdicts: Verdict[]): Verdict {
	const reasons = verdicts.flatMap((v) => (v.reason ? [v.reason] : []));
	const outcomes = verdicts.map((v) => v.outcome);
	const outcome = outcomes.includes("failed")
		? "failed"
		: outcomes.includes("rejected")
			? "rejected"
			: "ok";
	return outcome === "ok"
		? { outcome }
		: { outcome, reason: reasons.join("; ") };
}

function skippedNote(skipped: [string, CheckSpec][]): string[] {
	return skipped.length
		? [`skipped after a red check: ${listed(skipped.map(([name]) => name))}`]
		: [];
}

const coreShare = (concerts: number) =>
	Math.max(1, Math.floor(availableParallelism() / concerts));

async function runChecks(
	s: Sandboxed,
	context: HostContext,
	checks: [string, CheckSpec][],
	stopOnFail = false,
): Promise<Verdict[]> {
	const verdicts: Verdict[] = [];
	for (const [i, [name, spec]] of checks.entries()) {
		s.cores = coreShare(context.runningConcerts());
		const verdict = await runLines(s, `check '${name}'`, spec);
		verdicts.push(verdict);
		if (stopOnFail && verdict.outcome !== "ok") {
			s.log.push(...skippedNote(checks.slice(i + 1)));
			break;
		}
	}
	return verdicts;
}

async function execute(
	instance: HostInstance,
	inputs: Inputs,
	context: HostContext,
	live: Live,
): Promise<HostNodeResult> {
	const setup = setupIn(context);
	const config = checkConfig(instance.node.config);
	const target = requireTarget(setup);
	const checks = checksOf(config, target);
	const store = openTarget(setup.store, target.repo, target.sparse);
	const run = { concert: context.concert, instance, live, emit: context.emit };
	return withLane(
		store,
		setup,
		config.lane,
		inputs[LANE_PORT],
		run,
		async (open) => {
			const { lane, read } = open;
			const s = sandboxed(lane, setup, live);
			const output = join(context.scratch, OUTPUT_DIR);
			mkdirSync(output);
			s.output = output;
			s.writable.push({ src: output });
			const verdicts = await runChecks(s, context, checks, config.stopOnFail);
			const logs = join(context.scratch, "check.log");
			writeFileSync(logs, `${s.log.join("\n")}\n`);
			const { outcome, reason = "" } = overall(verdicts);
			if (outcome === "failed")
				return { outcome, reason, outputs: { logs, output } };
			const outputs = {
				logs,
				output,
				...(!read && { [LANE_PORT]: await lane.seal() }),
			};
			return outcome === "ok"
				? { outcome, outputs }
				: { outcome, reason, outputs };
		},
	);
}

export function checkKind(): NodeKind {
	const live = liveInstances();
	return {
		name: CHECK_KIND,
		config: CHECK_CONFIG,
		resultBy: { basis: "checked" },
		ports(node) {
			const lane = lanePorts(checkConfig(node.config).lane);
			return {
				in: lane.in,
				out: {
					logs: { [MAESTRO_TYPE]: CORE_TYPES.file },
					output: { [MAESTRO_TYPE]: CORE_TYPES.dir },
					...lane.out,
				},
			};
		},
		execute: (instance, inputs, context) =>
			live.execute(instance, (state) =>
				execute(instance, inputs, context, state),
			),
		cancel: (instance) => live.cancel(instance),
	};
}
