import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactRef, CodeContext } from "@maestro/sdk";
import { stepsOf } from "./restack";
import { classics, maestro } from "./testing/stub";

type Node = { id: string; kind: string };

/** The plan of `.maestro/restack.ts` composed under `--preset medium` with the packed classics. */
const planOf = async (): Promise<Node[]> =>
	JSON.parse(
		await maestro([
			"compose",
			".maestro/restack.ts",
			"--request",
			"x",
			"--revs",
			"HEAD^!",
			"--preset",
			"medium",
			"--json",
			"-c",
			`packs=[${await classics}]`,
		]),
	).plan.ir.nodes;

test("restack composes an apply of each commit and a resolver for it, then a changeset, with the node names the factory reads patches by", async () => {
	const nodes = await planOf();
	const ids = (kind: string) =>
		nodes.filter((n) => n.kind === kind).map((n) => n.id);
	// The factory folds a patch into the commit before it unless its lane version is named `.../apply`.
	expect(ids("repo.apply")).toEqual(["fold/first/apply", "fold/step/apply"]);
	expect(nodes.at(-1)).toMatchObject({ id: "result", kind: "repo.changeset" });
});

test("stepsOf cuts a changeset into one directory of each patch with its base", () => {
	const stack = mkdtempSync(join(tmpdir(), "restack-stack-"));
	const scratch = mkdtempSync(join(tmpdir(), "restack-scratch-"));
	writeFileSync(join(stack, "base"), "abc\n");
	for (const n of [1, 2])
		writeFileSync(join(stack, `000${n}.patch`), "patch\n");
	const ctx = { path: (ref: ArtifactRef) => ref.path, scratch } as CodeContext;
	const { steps } = stepsOf({ stack: { path: stack } as ArtifactRef }, ctx);
	expect(steps.map((s) => readdirSync(s).sort())).toEqual([
		["0001.patch", "base"],
		["0002.patch", "base"],
	]);
	expect(readFileSync(join(steps[1] ?? "", "base"), "utf8")).toBe("abc\n");
});
