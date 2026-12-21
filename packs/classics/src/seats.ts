import { MarkdownOut, seat } from "@maestro/host-repo-sdk";
import { Answers, Findings, Rulings, TestMap, Verdict } from "./types";

export const agent = seat("agent", { profile: "classics/agent" });

export const scout = seat("scout", {
	profile: "classics/scout",
	reply: { answers: Answers },
});

export const planner = seat("planner", {
	profile: "classics/planner",
	out: { plan: MarkdownOut("plan.md") },
});

export const builder = seat("builder", { profile: "classics/builder" });

/** The builder for a target with no test suite: the same seat name, so a rebinding of `builder` holds either way. */
const untestedBuilder = seat("builder", {
	profile: "classics/builder-untested",
});

/** The builder seat of a concert whose `tests` param is `tests`. */
export const builderOf = (tests: boolean) =>
	tests ? builder : untestedBuilder;

export const tester = seat("tester", {
	profile: "classics/tester",
	reply: { map: TestMap },
});

const LENS_REPLY = { findings: Findings };

export const lens = seat("lens", {
	profile: "classics/lens",
	verdict: true,
	reply: LENS_REPLY,
});

export const deepLens = seat("deep-lens", {
	profile: "classics/deep-lens",
	verdict: true,
	reply: LENS_REPLY,
});

export const topLens = seat("top-lens", {
	profile: "classics/top-lens",
	verdict: true,
	reply: LENS_REPLY,
});

export const lensStandards = seat("lens-standards", {
	profile: "classics/lens",
	verdict: true,
	reply: LENS_REPLY,
});

export const deepLensStandards = seat("deep-lens-standards", {
	profile: "classics/deep-lens",
	verdict: true,
	reply: LENS_REPLY,
});

export const topLensStandards = seat("top-lens-standards", {
	profile: "classics/top-lens",
	verdict: true,
	reply: LENS_REPLY,
});

export const crossLens = seat("cross-lens", {
	profile: "classics/cross-lens",
	verdict: true,
	reply: LENS_REPLY,
});

export const skeptic = seat("skeptic", {
	profile: "classics/skeptic",
	verdict: true,
	reply: { rulings: Rulings },
});

export const consolidator = seat("consolidator", {
	profile: "classics/consolidator",
	reply: { verdict: Verdict },
});
