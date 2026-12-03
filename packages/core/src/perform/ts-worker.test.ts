import { expect, test } from "bun:test";
import { validator } from "@maestro/ir";
import { portCheck } from "./execute";
import { tsWorker } from "./ts-worker";

test("tsWorker settles failed on inputs off the in schemas, without calling the function", async () => {
	let called = false;
	const worker = tsWorker(
		async () => () => {
			called = true;
			return {};
		},
		portCheck(validator()),
	);
	const result = await worker.invoke(
		{
			instance: { node: "n", expansion: "" },
			worker: {
				runtime: "ts",
				module: "worker.ts",
				export: "execute",
				codeHash: "hash",
			},
			in: { n: { type: "integer" } },
			inputs: { n: "one" },
			context: {
				concert: "c1",
				clock: 0,
				artifacts: "/area",
				scratch: "/scratch/c1",
				env: {},
			},
		},
		() => {},
	);
	expect(result).toEqual({
		outcome: "failed",
		reason: "input 'n' must be integer",
	});
	expect(called).toBe(false);
});
