import { expect, test } from "bun:test";
import type { Issue } from "../../.maestro/forge";
import { keeper } from "./keep";
import { fakeMaestro, type Recorded } from "./test-support";

const concert = (
	id: string,
	tour: string,
	over: Partial<Recorded> = {},
): Recorded => ({
	id,
	tour,
	status: "ok",
	pack: "slice",
	composition: "slice",
	...over,
});
const ticket = (number: number): Issue => ({
	number,
	url: `https://forge.example/issues/${number}`,
	title: "Greet",
	body: "",
	labels: [],
});

function setup(concerts: Recorded[]) {
	const maestro = fakeMaestro(concerts, {}, {});
	const said: string[] = [];
	const warned: string[] = [];
	const keeps = keeper({
		maestro: maestro.maestro,
		say: (line) => said.push(line),
		warn: (line) => warned.push(line),
	});
	return { ...maestro, keeps, said, warned };
}

test("a sweep marks each factory concert of an open ticket and clears those of a closed one, landed or not", async () => {
	const t = setup([
		concert("open", "v0.1.0.i1"),
		concert("landed", "v0.0.9.i2", {
			pack: "publish",
			composition: "publish",
			keep: true,
		}),
		concert("check", "v0.1.0.i1", {
			pack: "landing-check",
			composition: "landing-check",
		}),
		concert("held", "v0.1.0.i1", { keep: true }),
		concert("dropped", "v0.1.0.i3", { keep: true }),
		concert("unmarked", "v0.1.0.i3"),
		concert("replay", "bench.arm.i1"),
		concert("of-bench-milestone", "bench.i1"),
		concert("by-hand", "v0.1.0.spike", { keep: true }),
		concert("other", "v0.1.0.i3", {
			pack: "x",
			composition: "x",
			keep: true,
		}),
	]);
	await t.keeps.sweep([ticket(1)]);
	expect(t.marks.toSorted()).toEqual([
		"clear dropped",
		"clear landed",
		"keep check",
		"keep of-bench-milestone",
		"keep open",
	]);
	t.keeps.check();
});

test.each([
	["concerts", [concert("a", "v0.1.0.i1"), concert("b", "v0.1.0.i1")]],
	["no concert", []],
])(
	"with a maestro that has no keep mark and %s, the tick says so once and changes none",
	async (_, concerts) => {
		const t = setup(concerts);
		t.withoutKeep();
		await t.keeps.sweep([ticket(1)]);
		await t.keeps.started("a");
		expect(t.marks).toEqual([]);
		expect(t.said).toHaveLength(1);
		t.keeps.check();
	},
);

test("a mark that cannot be changed warns with its concert and cause, leaves the rest to be marked and fails the check", async () => {
	const t = setup([concert("pruning", "v0.1.0.i1"), concert("b", "v0.1.0.i1")]);
	t.unmarkable.add("pruning");
	await t.keeps.sweep([ticket(1)]);
	expect(t.marks).toEqual(["keep b"]);
	expect(t.said).toEqual([]);
	expect(t.warned.join()).toContain("a prune has pruning");
	expect(() => t.keeps.check()).toThrow("pruning");
});

test("a started concert that cannot be marked for want of maestro fails the check, not the start", async () => {
	const t = setup([]);
	t.maestro.hasKeep = async () => {
		throw new Error("maestro keep: killed");
	};
	await t.keeps.started("lost");
	expect(() => t.keeps.check()).toThrow("lost");
});
