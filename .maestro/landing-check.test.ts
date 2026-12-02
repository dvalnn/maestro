import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { call, classics, maestro, targetRepo } from "./testing/stub";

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

/** A stub perform of `.maestro/landing-check.ts` on a repository whose `just check` runs `recipe`. */
async function performOn(recipe: string) {
	const repo = targetRepo();
	writeFileSync(join(repo, "justfile"), `check:\n\t${recipe}\n`);
	Bun.spawnSync(["git", "-C", repo, "add", "."]);
	Bun.spawnSync([
		"git",
		"-C",
		repo,
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@t",
		"commit",
		"-qm",
		"justfile",
	]);
	const ran = await call([
		"perform",
		".maestro/landing-check.ts",
		"--json",
		"-c",
		`packs=[${await classics}]`,
		"-c",
		`target.repo=${repo}`,
		"-c",
		'target.prepare="true"',
		"-c",
		`sandbox.path=[${dirname(Bun.which("just") ?? "")}]`,
	]);
	return JSON.parse(ran.out);
}

// A tolerant dependent would settle ok after a failed check, and the factory would publish a merge that fails.
test("a failing just check settles the landing check rejected with the check's logs, a passing one ok", async () => {
	const failed = await performOn("echo broken; exit 1");
	expect(failed.status).toBe("rejected");
	expect(
		readFileSync(join(failed.artifacts, failed.outputs.logs.path), "utf8"),
	).toContain("broken");
	expect((await performOn("true")).status).toBe("ok");
});
