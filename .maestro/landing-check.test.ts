import { expect, test } from "bun:test";
import { classics, maestro } from "./testing/stub";

type Node = { id: string; kind?: string; config?: unknown };

/** The plan of `.maestro/landing-check.ts`. */
const planOf = async () =>
	JSON.parse(
		await maestro([
			"compose",
			".maestro/landing-check.ts",
			"--json",
			"-c",
			`packs=[${await classics}]`,
		]),
	).plan;

test("landing-check composes one check running just check on a fresh lane, then a changeset of that lane", async () => {
	const { nodes }: { nodes: Node[] } = (await planOf()).ir;
	const kinds = nodes.map((n) => n.kind);
	expect(kinds.filter((k) => k === "repo.check")).toHaveLength(1);
	expect(kinds).toContain("repo.changeset");
	const check = nodes.find((n) => n.kind === "repo.check");
	expect(JSON.stringify(check)).toContain("just check");
	expect(JSON.stringify(check)).toContain("fresh");
});

test("landing-check hands a rejected check's logs on: its edge into the node that outputs them tolerates a rejection", async () => {
	const {
		edges,
	}: {
		edges: {
			from: { node: string };
			to: { node: string };
			tolerate?: string;
		}[];
	} = (await planOf()).ir;
	expect(
		edges.find(
			(e) => e.from.node === "check" && e.to.node === "landed" && e.tolerate,
		),
	).toMatchObject({ tolerate: "rejected" });
});
