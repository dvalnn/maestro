import { expect, test } from "bun:test";
import type { Ir } from "@maestro/ir";
import type { Host } from "../host";
import { noteCounts } from "./notes";

test("notes are counted by heading over every instance, by the host of each node's kind", () => {
	const host = (name: string, notes?: Record<string, string[]>) =>
		({ name, ...(notes && { text: { notes: () => notes } }) }) as Host;
	const ir = {
		nodes: [
			{ id: "a", kind: "talks.agent" },
			{ id: "b", kind: "silent.agent" },
		],
	} as unknown as Ir;
	const hosts = [
		host("talks", { Lessons: ["x", "y"], Obstacles: ["z"] }),
		host("silent"),
	];
	const left = (node: string) => ({ concert: "c", node, enrichment: {} });
	expect(noteCounts(hosts, ir, [left("a"), left("b"), left("a")])).toEqual({
		Lessons: 4,
		Obstacles: 2,
	});
});
