import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	lutimesSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { commitTo } from "../host/test-support";
import { bubblewrap } from "../sandbox/index";
import { type Changeset, type Lane, openLanes } from "./index";
import { describeFailure, gitDirOf } from "./lanes";

const dirs: string[] = [];
const tmp = (name: string) => {
	const d = mkdtempSync(join(tmpdir(), `lane-${name}-`));
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ENV = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_AUTHOR_NAME: "op",
	GIT_AUTHOR_EMAIL: "op@x",
	GIT_COMMITTER_NAME: "op",
	GIT_COMMITTER_EMAIL: "op@x",
	GIT_CONFIG_COUNT: "2",
	GIT_CONFIG_KEY_0: "maintenance.auto",
	GIT_CONFIG_VALUE_0: "false",
	GIT_CONFIG_KEY_1: "gc.auto",
	GIT_CONFIG_VALUE_1: "0",
};

function git(cwd: string, ...args: string[]): string {
	const p = Bun.spawnSync(["git", ...args], { cwd, env: ENV });
	if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr}`);
	return p.stdout.toString().trim();
}

function toyTarget(): string {
	const t = tmp("target");
	git(t, "init", "-q", "-b", "main");
	writeFileSync(join(t, "a.txt"), "a\n");
	git(t, "add", "a.txt");
	git(t, "commit", "-qm", "one");
	writeFileSync(join(t, "b.txt"), "b\n");
	git(t, "add", "b.txt");
	git(t, "commit", "-qm", "two");
	return t;
}

function applyToBase(target: string, base: string, patches: string[]) {
	const c = tmp("apply");
	git(c, "clone", "-q", target, ".");
	git(c, "checkout", "-q", "--detach", base);
	const mbox = join(tmp("mbox"), "series.mbox");
	writeFileSync(mbox, patches.join(""));
	if (patches.length) git(c, "am", "-q", mbox);
	return c;
}

describe("fresh", () => {
	test("cuts a lane at the base, and its sealed version leaves a changeset that applies to the base", async () => {
		const target = toyTarget();
		const lanes = openLanes({ target, root: tmp("root") });
		const lane = await lanes.fresh("main~1", "c1.build");
		expect(readFileSync(join(lane.dir, "a.txt"), "utf8")).toBe("a\n");
		writeFileSync(join(lane.dir, "a.txt"), "a2\n");
		writeFileSync(join(lane.dir, "new.txt"), "new\n");

		expect(await lane.seal()).toBe("c1.build");
		const cs = await lanes.changeset("c1.build");

		expect(cs.base).toBe(git(target, "rev-parse", "main~1"));
		expect(cs.patches).toHaveLength(1);
		const applied = applyToBase(target, cs.base, cs.patches);
		expect(readFileSync(join(applied, "a.txt"), "utf8")).toBe("a2\n");
		expect(readFileSync(join(applied, "new.txt"), "utf8")).toBe("new\n");
	});

	test("a lane's change list gives paths as written", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		const lane = await lanes.fresh("main", "c1.build");
		const path = "café\tcase.txt";
		writeFileSync(join(lane.dir, path), "new\n");
		expect(await lane.changes()).toEqual([path]);
	});

	test("standing says whether the working copy holds a commit, is held by it, or neither holds the other", async () => {
		const target = toyTarget();
		const lanes = openLanes({ target, root: tmp("root") });
		const first = await lanes.fresh("main~1", "c1.a");
		writeFileSync(join(first.dir, "new.txt"), "new\n");
		await first.seal();
		const sealedFirst = first.head();
		const second = await lanes.fresh("main~1", "c1.b");
		const cut = second.head();
		expect(await second.standing(cut)).toBe("holds");
		expect(await second.standing(sealedFirst)).toBe("held");
		writeFileSync(join(second.dir, "other.txt"), "other\n");
		await second.seal();
		expect(await second.standing(cut)).toBe("holds");
		expect(await second.standing(sealedFirst)).toBe("apart");
	});

	// The store is set so that any maintenance of git's own would prune at once.
	test("a fetch into the store leaves an object that no ref names", async () => {
		const target = toyTarget();
		const root = tmp("root");
		const lanes = openLanes({ target, root });
		await lanes.fresh("main", "c1.a");
		const store = gitDirOf(root);
		for (const [key, value] of [
			["maintenance.strategy", "gc"],
			["gc.autoPackLimit", "1"],
			["gc.autoDetach", "false"],
			["gc.pruneExpire", "now"],
			["fetch.unpackLimit", "1"],
		] as const)
			git(store, "config", key, value);
		const file = join(tmp("loose"), "only-here");
		writeFileSync(file, "only here\n");
		const unnamed = git(store, "hash-object", "-w", file);

		// Each fetch adds a pack, and the second is one too many.
		for (const name of ["c.txt", "d.txt"]) {
			commitTo(target, { [name]: name });
			await lanes.fresh("main", `c1.${name.slice(0, 1)}2`);
		}

		expect(git(store, "cat-file", "-t", unnamed)).toBe("blob");
	});

	test("a lane that changed nothing seals to a version with an empty changeset", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		await (await lanes.fresh("main", "c1.noop")).seal();
		expect((await lanes.changeset("c1.noop")).patches).toEqual([]);
	});

	test("a base that is no commit of the target names the base and the target", async () => {
		const target = toyTarget();
		const lanes = openLanes({ target, root: tmp("root") });
		await expect(lanes.fresh("no-such-branch", "c1.a")).rejects.toThrow(
			"no-such-branch",
		);
	});

	test("a lane seals at most once, and a re-run of its instance takes back its lane and version", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		const lane = await lanes.fresh("main", "c1.a");
		writeFileSync(join(lane.dir, "first.txt"), "1\n");
		await lane.seal();
		await expect(lane.seal()).rejects.toThrow(/already sealed/);
		const again = await lanes.fresh("main", "c1.a");
		expect(existsSync(join(again.dir, "first.txt"))).toBe(false);
		writeFileSync(join(again.dir, "second.txt"), "2\n");
		await again.seal();
		const fork = await lanes.fork("c1.a", "c1.b");
		expect(existsSync(join(fork.dir, "first.txt"))).toBe(false);
		expect(existsSync(join(fork.dir, "second.txt"))).toBe(true);
	});
});

describe("commits", () => {
	// `toyTarget` with `feature` two commits past `main~1`, and `main` one past it; `merged` merges `main` into
	// `feature`, and `x` and `y` are a criss-cross of `x0` and `y0`, which both branch from `main`.
	function seriesTarget(): string {
		const t = toyTarget();
		git(t, "checkout", "-qb", "feature");
		commitTo(t, { "c.txt": "c.txt\n" });
		commitTo(t, { "d.txt": "d.txt\n" });
		git(t, "checkout", "-q", "main");
		commitTo(t, { "e.txt": "e.txt\n" });
		git(t, "checkout", "-qb", "merged", "feature");
		git(t, "merge", "-q", "--no-edit", "main");
		for (const side of ["x", "y"]) {
			git(t, "checkout", "-qb", side, "main");
			commitTo(t, { [`${side}0.txt`]: "x\n" });
		}
		git(t, "checkout", "-q", "x");
		git(t, "merge", "-q", "--no-edit", "y~0");
		git(t, "checkout", "-q", "y");
		git(t, "merge", "-q", "--no-edit", "x~1");
		git(t, "checkout", "-q", "--orphan", "orphan");
		commitTo(t, { "o.txt": "o\n" });
		git(t, "checkout", "-q", "main");
		return t;
	}

	const subjects = (cs: Changeset) =>
		cs.patches.map((p) => /^Subject: \[PATCH[^\]]*\] (.*)$/m.exec(p)?.[1]);

	test.each([
		["main..feature", "main~1", ["c.txt", "d.txt"]],
		["feature^!", "feature~1", ["d.txt"]],
		["feature", "main~1", ["c.txt", "d.txt"]],
	])("%s seals its commits on base %s", async (revs, base, files) => {
		const target = seriesTarget();
		const lanes = openLanes({ target, root: tmp("root") });
		await lanes.commits(revs, "main", "c1.commits");
		await lanes.commits(revs, "main", "c1.commits"); // a re-run takes the first seal back
		const cs = await lanes.changeset("c1.commits");
		expect(cs.base).toBe(git(target, "rev-parse", base));
		expect(subjects(cs)).toEqual(files);
		const fork = await lanes.fork("c1.commits", "c1.fork");
		expect(readFileSync(join(fork.dir, "d.txt"), "utf8")).toBe("d.txt\n");
	});

	const LINEAR =
		"is not one linear series of commits. Pass A..B or C^! with no merge in it";
	const refused: [revs: string, message: string, base?: string][] = [
		[
			"nope..main",
			"fatal: bad revision 'nope..main'\nPass A..B, C^!, or a branch, tag or commit id",
		],
		[
			"main:a.txt",
			"dereferences to blob type\nfatal: Needed a single revision\nPass A..B, C^!, or a branch, tag or commit id",
		],
		[
			"main..main~1",
			"'main..main~1' names no commit past its base SHORT. Pass a range with a commit in it, such as main..feature",
		],
		[
			"main~1",
			"'main~1' names no commit past target.base 'main'. Pass a range with a commit in it, such as main..feature",
		],
		[
			"main~1",
			"'main~1' names no commit past HEAD. Pass a range with a commit in it, such as main..feature",
			"HEAD",
		],
		[
			"orphan..feature",
			"'orphan..feature' shares no history with its base\nPass A..B, C^!, or a branch, tag or commit id",
		],
		[
			"feature..orphan",
			"'feature..orphan' shares no history with its base\nPass A..B, C^!, or a branch, tag or commit id",
		],
		[
			"orphan",
			"'orphan' shares no history with its base\nPass A..B, C^!, or a branch, tag or commit id",
		],
		[
			"--",
			"'--' names no revision\nPass A..B, C^!, or a branch, tag or commit id",
		],
		["main...feature", `'main...feature' ${LINEAR}`],
		["merged^!", `'merged^!' ${LINEAR}`],
		["x..y", `'x..y' ${LINEAR}`],
		["main..merged", `'main..merged' ${LINEAR}`],
	];
	test.each(refused)("%s is refused", async (revs, message, base = "main") => {
		const target = seriesTarget();
		const lanes = openLanes({ target, root: tmp("root") });
		const short = git(target, "rev-parse", "--short", "main~1");
		await expect(lanes.commits(revs, base, "c1.commits")).rejects.toThrow(
			message.replace("SHORT", short),
		);
		await expect(lanes.changeset("c1.commits")).rejects.toThrow(
			/unknown version c1\.commits: .*\n.*maestro ls <concert> --json/,
		);
	});
});

describe("a working-copy seed", () => {
	const seeded = (target: string) =>
		openLanes({ target, root: tmp("root") }).fresh(
			{ kind: "working-copy" },
			"c1.a",
		);
	const read = (lane: Lane, path: string) =>
		readFileSync(join(lane.dir, path), "utf8");
	// git rereads a file as new as its index, whatever the index says of it.
	const age = (path: string) => {
		const old = new Date("2020-01-01T00:00:00Z");
		lutimesSync(path, old, old);
	};

	test("takes a staged file as it stands on disk, even one git ignores, and one the sparse set leaves out as HEAD holds it", async () => {
		const target = toyTarget();
		commitTo(target, {
			".gitignore": "*.log\n",
			"link.txt": "file\n",
			"omit/f.txt": "HEAD\n",
		});
		git(target, "sparse-checkout", "set", "--no-cone", "/*", "!/omit/");
		writeFileSync(join(target, "b.txt"), "staged\n");
		git(target, "add", "b.txt");
		writeFileSync(join(target, "b.txt"), "on disk\n");
		for (const path of ["a.txt", "forced.log"]) {
			writeFileSync(join(target, path), `${path} staged\n`);
			age(join(target, path));
			git(target, "add", "-f", path);
		}
		rmSync(join(target, "link.txt"));
		symlinkSync("a.txt", join(target, "link.txt"));
		age(join(target, "link.txt"));
		git(target, "add", "link.txt");
		const blob = git(target, "rev-parse", ":a.txt");
		git(target, "update-index", "--cacheinfo", `100644,${blob},omit/f.txt`);
		git(target, "update-index", "--skip-worktree", "omit/f.txt");

		const lane = await seeded(target);

		expect(read(lane, "b.txt")).toBe("on disk\n");
		expect(read(lane, "forced.log")).toBe("forced.log staged\n");
		expect(read(lane, "a.txt")).toBe("a.txt staged\n");
		expect(readlinkSync(join(lane.dir, "link.txt"))).toBe("a.txt");
		expect(read(lane, "omit/f.txt")).toBe("HEAD\n");
	});

	test("takes a submodule's new commit and runs no filter process, configured hook or submodule filter", async () => {
		const source = toyTarget();
		const target = toyTarget();
		for (const name of ["moved", "edited"])
			git(target, "clone", "-q", source, name);
		git(target, "add", "moved", "edited");
		git(target, "commit", "-qm", "submodules");
		commitTo(join(target, "moved"), { "c.txt": "c\n" });
		const marker = join(tmp("marker"), "ran");
		const command = `touch '${marker}'; true`;
		for (const [dir, filter] of [
			[target, "outer"],
			[join(target, "edited"), "inner"],
		] as const) {
			writeFileSync(join(dir, ".gitattributes"), `*.txt filter=${filter}\n`);
			// As long as the committed content, or git tells the two apart by size and runs no filter.
			writeFileSync(join(dir, "a.txt"), "z\n");
		}
		git(join(target, "edited"), "config", "filter.inner.clean", command);
		git(target, "config", "filter.outer.process", command);
		git(target, "config", "hook.probe.command", command);
		git(target, "config", "hook.probe.event", "post-index-change");

		const lane = await seeded(target);

		expect(git(lane.dir, "rev-parse", "HEAD:moved")).toBe(
			git(join(target, "moved"), "rev-parse", "HEAD"),
		);
		expect(existsSync(marker)).toBe(false);
	});

	test("keeps the committed form of an unchanged file that a filter manages", async () => {
		const target = toyTarget();
		git(target, "config", "filter.upper.clean", "tr A-Z a-z");
		git(target, "config", "filter.upper.smudge", "tr a-z A-Z");
		commitTo(target, {
			".gitattributes": "*.up filter=upper\n*.raw filter=\n",
			"1.raw": "old\n",
			"2.raw": "old\n",
			"3.raw": "old\n",
			"same.up": "SAME\n",
			"mode.up": "MODE\n",
			"edited.up": "OLD\n",
			"grown.up": "OLD\n",
			"staged.up": "OLD\n",
			"plain.txt": "old\n",
		});
		// Newer than the index, as a file checked out in the index's own second counts, so git rereads each one.
		const late = new Date("2050-01-01T00:00:00Z");
		const touch = (path: string) => utimesSync(join(target, path), late, late);
		for (const path of ["same.up", "mode.up", "grown.up", "plain.txt"])
			touch(path);
		git(target, "update-index", "--refresh");
		writeFileSync(join(target, "staged.up"), "STAGED\n");
		git(target, "add", "staged.up");
		chmodSync(join(target, "mode.up"), 0o755);
		for (const path of ["1.raw", "2.raw", "3.raw"])
			writeFileSync(join(target, path), "new\n");
		writeFileSync(join(target, "edited.up"), "NEW\n");
		writeFileSync(join(target, "grown.up"), "GROWN\n");
		writeFileSync(join(target, "plain.txt"), "new\n");
		touch("grown.up");
		touch("plain.txt");

		const lane = await seeded(target);

		expect(read(lane, "same.up")).toBe("same\n");
		expect(read(lane, "mode.up")).toBe("mode\n");
		expect(lstatSync(join(lane.dir, "mode.up")).mode & 0o111).not.toBe(0);
		expect(read(lane, "edited.up")).toBe("NEW\n");
		expect(read(lane, "grown.up")).toBe("GROWN\n");
		expect(read(lane, "staged.up")).toBe("STAGED\n");
		expect(read(lane, "plain.txt")).toBe("new\n");
		expect(read(lane, "3.raw")).toBe("new\n");
	});

	test("is one commit for the same content on the same base, whenever it is taken", async () => {
		const target = toyTarget();
		writeFileSync(join(target, "a.txt"), "edited\n");
		const lanes = openLanes({ target, root: tmp("root") });
		const first = await lanes.seed({ kind: "working-copy" });
		// git dates a commit in whole seconds.
		await Bun.sleep(1100);
		expect(await lanes.seed({ kind: "working-copy" })).toBe(first);
	});
});

describe("fork and extend", () => {
	async function sealed(lanes: ReturnType<typeof openLanes>, at: string) {
		const lane = await lanes.fresh("main", at);
		writeFileSync(join(lane.dir, "a.txt"), "v1\n");
		writeFileSync(join(lane.dir, "ignored.log"), "scratch\n");
		writeFileSync(join(lane.dir, ".gitignore"), "*.log\n");
		await lane.seal();
		return lane;
	}

	test("extend continues the lane in place and yields the next version, chained in the changeset", async () => {
		const target = toyTarget();
		const lanes = openLanes({ target, root: tmp("root") });
		const first = await sealed(lanes, "c1.build");

		const next = await lanes.extend("c1.build", "c1.fix");
		expect(readFileSync(join(next.dir, "a.txt"), "utf8")).toBe("v1\n");
		expect(existsSync(join(next.dir, "ignored.log"))).toBe(true); // the same working copy
		expect(existsSync(first.dir)).toBe(false);
		writeFileSync(join(next.dir, "a.txt"), "v2\n");
		await next.seal();

		const cs = await lanes.changeset("c1.fix");
		expect(cs.patches).toHaveLength(2);
		const applied = applyToBase(target, cs.base, cs.patches);
		expect(readFileSync(join(applied, "a.txt"), "utf8")).toBe("v2\n");
		expect(existsSync(join(applied, "ignored.log"))).toBe(false);
		expect((await lanes.changeset("c1.build")).patches).toHaveLength(1);
	});

	test("changeset since a version holds only the patches after it, based at that version's commit", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		await sealed(lanes, "c1.build");
		const next = await lanes.extend("c1.build", "c1.fix");
		writeFileSync(join(next.dir, "a.txt"), "v2\n");
		await next.seal();

		const full = await lanes.changeset("c1.fix");
		const after = await lanes.changeset("c1.fix", "c1.build");
		expect(after.patches).toHaveLength(1);
		expect(full.patches).toHaveLength(2);
		expect(after.patches[0]).toContain("-v1");
		expect(after.base).not.toBe(full.base);
		expect((await lanes.changeset("c1.fix", "c1.fix")).patches).toEqual([]);
	});

	test("changeset since a version the lane does not extend names both versions", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		await sealed(lanes, "c1.build");
		const side = await lanes.fork("c1.build", "c1.side");
		writeFileSync(join(side.dir, "a.txt"), "side\n");
		await side.seal();
		const next = await lanes.extend("c1.build", "c1.fix");
		writeFileSync(join(next.dir, "a.txt"), "v2\n");
		await next.seal();
		await expect(lanes.changeset("c1.fix", "c1.side")).rejects.toThrow(
			"c1.side",
		);
	});

	test("an unchanged lane at the end of an extend chain seals to its parent and adds no patch", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		await sealed(lanes, "c1.build");
		await (await lanes.extend("c1.build", "c1.check")).seal();
		expect((await lanes.changeset("c1.check")).patches).toHaveLength(1);
		const fork = await lanes.fork("c1.check", "c1.look");
		expect(readFileSync(join(fork.dir, "a.txt"), "utf8")).toBe("v1\n");
	});

	test("an extend that cannot move the lane does not use up the version's one extension", async () => {
		const root = tmp("root");
		const lanes = openLanes({ target: toyTarget(), root });
		const first = await sealed(lanes, "c1.build");
		const home = join(first.dir, "..");
		renameSync(home, `${home}.away`);
		writeFileSync(home, "");
		await expect(lanes.extend("c1.build", "c1.fix")).rejects.toThrow(home);
		rmSync(home);
		renameSync(`${home}.away`, home);
		const next = await lanes.extend("c1.build", "c1.fix");
		expect(next.checkedOut).toBe(false);
		expect(readFileSync(join(next.dir, "a.txt"), "utf8")).toBe("v1\n");
	});

	test("a released extension lets another instance extend the version, and its sealed versions stay", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		await sealed(lanes, "c1.build");
		const fix = await lanes.extend("c1.build", "c1.fix");
		writeFileSync(join(fix.dir, "a.txt"), "v2\n");
		await fix.seal();
		await (await lanes.extend("c1.fix", "c1.check")).seal();
		await expect(lanes.extend("c1.build", "c1.other")).rejects.toThrow(
			"c1.build",
		);

		await lanes.releaseExtensions("c1");
		const other = await lanes.extend("c1.build", "c1.other");
		expect(readFileSync(join(other.dir, "a.txt"), "utf8")).toBe("v1\n");
		const again = await lanes.extend("c1.fix", "c1.again");
		expect(readFileSync(join(again.dir, "a.txt"), "utf8")).toBe("v2\n");
		expect((await lanes.changeset("c1.check")).patches).toHaveLength(2);
		await expect(lanes.extend("c1.build", "c1.third")).rejects.toThrow(
			"c1.build",
		);
	});

	test("an instance that extends a version again after a release holds it against another instance", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		await sealed(lanes, "c1.build");
		await lanes.extend("c1.build", "c1.fix");

		await lanes.releaseExtensions("c1");
		await lanes.extend("c1.build", "c1.fix");
		await expect(lanes.extend("c1.build", "c1.other")).rejects.toThrow(
			"c1.build",
		);
	});

	test("releasing one concert's extensions leaves another concert's held", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		await sealed(lanes, "c1.build");
		await sealed(lanes, "c2.build");
		await lanes.extend("c1.build", "c1.fix");
		await lanes.extend("c2.build", "c2.fix");

		await lanes.releaseExtensions("c1");
		await lanes.extend("c1.build", "c1.other");
		await expect(lanes.extend("c2.build", "c2.other")).rejects.toThrow(
			"c2.build",
		);
	});

	test("extend opens a lane from the version's sealed commit when its working copy is gone", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		const first = await sealed(lanes, "c1.build");
		first.discard();
		const next = await lanes.extend("c1.build", "c1.fix");
		expect(next.checkedOut).toBe(true);
		expect(readFileSync(join(next.dir, "a.txt"), "utf8")).toBe("v1\n");
		expect(existsSync(join(next.dir, "ignored.log"))).toBe(false);
		writeFileSync(join(next.dir, "a.txt"), "v2\n");
		await next.seal();
		expect((await lanes.changeset("c1.fix", "c1.build")).patches).toHaveLength(
			1,
		);
	});

	const errno = (code: string, message: string, path: string) =>
		Object.assign(new Error(`${code}: ${message}`), { code, path });

	test.each([
		["EACCES", "permission denied, mkdir '/r/x'", "/r/x", "writable"],
		["ENOSPC", "no space left on device, write", "/r/x", "writable"],
		["ENOTDIR", "not a directory, mkdir '/r/x'", "/r/x", "writable"],
		["EBUSY", "resource busy or locked, rename '/r/x'", "/r/x", "still exists"],
		[
			"ENOENT",
			"no such file or directory, rename '/r/x'",
			"/r/x",
			"still exists",
		],
	])("a %s is named, with the fix that fits it", (code, message, path, fix) => {
		const e = describeFailure(
			"seal lane c1.a",
			errno(code, message, path),
			"/r",
		);
		const text = String(e instanceof Error && e.message);
		expect(text).toContain("/r/x");
		expect(text).toContain(fix);
	});

	test("a missing git is not read as a path", () => {
		const e = describeFailure(
			"seal lane c1.a",
			errno("ENOENT", "no such file or directory, posix_spawn 'git'", "git"),
			"/r",
		);
		const text = String(e instanceof Error && e.message);
		expect(text).toContain("git");
		expect(text).toContain("PATH");
		expect(text).not.toContain(" at ");
	});

	test("an error the lanes raise on purpose is not rewritten", () => {
		const own = new Error("c1.a is already sealed");
		expect(describeFailure("seal lane c1.a", own, "/r")).toBe(own);
	});

	test("a git failure names the repository git ran against, and not its raw words", async () => {
		const broken = tmp("root");
		mkdirSync(join(broken, "store.git"));
		const store = await openLanes({ target: toyTarget(), root: broken })
			.fresh("main", "c1.a")
			.catch((e) => e.message);
		expect(store).toContain(join(broken, "store.git"));
		expect(store).not.toMatch(/fatal:|failed: /);

		const target = tmp("not-a-repo");
		const elsewhere = await openLanes({ target, root: tmp("root") })
			.fresh("main", "c1.a")
			.catch((e) => e.message);
		expect(elsewhere).toContain(`at ${target}: git rev-parse`);
		expect(elsewhere).toContain(`Check that ${target} is an intact git`);
	});

	test("an unwritable lane store gives the wrapped message", async () => {
		const blocker = join(tmp("blocker"), "file");
		writeFileSync(blocker, "");
		const unwritable = openLanes({
			target: toyTarget(),
			root: join(blocker, "lanes"),
		});
		const message = await unwritable
			.fresh("main", "c1.a")
			.catch((e) => e.message);
		expect(message).toContain(join(blocker, "lanes"));
		expect(message).not.toMatch(/Error|ENOTDIR|errno/);
	});

	test("a read says read where a fork says fork", async () => {
		const root = tmp("root");
		const lanes = openLanes({ target: toyTarget(), root });
		await sealed(lanes, "c1.build");
		const lanesDir = join(root, "lanes");
		rmSync(lanesDir, { recursive: true });
		writeFileSync(lanesDir, "");
		await expect(lanes.read("c1.build", "c1.look")).rejects.toThrow(
			"cannot read the lane of c1.build for c1.look at",
		);
		await expect(lanes.fork("c1.build", "c1.look")).rejects.toThrow(
			"cannot fork the lane of c1.build for c1.look at",
		);
	});

	test("a version is extended at most once, but its extender may re-open it", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		await sealed(lanes, "c1.build");
		const first = await lanes.extend("c1.build", "c1.fix");
		writeFileSync(join(first.dir, "a.txt"), "half-done\n");
		await expect(lanes.extend("c1.build", "c1.other")).rejects.toThrow(
			/already extended/,
		);
		const retry = await lanes.extend("c1.build", "c1.fix");
		expect(readFileSync(join(retry.dir, "a.txt"), "utf8")).toBe("v1\n");
		retry.discard();
		const dropped = await lanes.extend("c1.build", "c1.fix");
		expect(readFileSync(join(dropped.dir, "a.txt"), "utf8")).toBe("v1\n");
		await dropped.seal();
	});

	test("fork copies the version's content into a new lane, any number of times, independent of later extensions", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		await sealed(lanes, "c1.build");
		const a = await lanes.fork("c1.build", "c1.reviewA");
		const extended = await lanes.extend("c1.build", "c1.fix");
		writeFileSync(join(extended.dir, "a.txt"), "v2\n");
		await extended.seal();
		const b = await lanes.fork("c1.build", "c1.reviewB");

		for (const lane of [a, b]) {
			expect(readFileSync(join(lane.dir, "a.txt"), "utf8")).toBe("v1\n");
			expect(existsSync(join(lane.dir, "ignored.log"))).toBe(false); // a version holds no ignored files
		}
		writeFileSync(join(a.dir, "r.txt"), "r\n");
		await a.seal();
		expect((await lanes.changeset("c1.reviewA")).patches).toHaveLength(2);
	});

	test("a later concert forks a lane left by an earlier one through its lane ref, and cannot extend it", async () => {
		const target = toyTarget();
		const root = tmp("root");
		const earlier = openLanes({ target, root });
		await sealed(earlier, "c1.build");

		const later = openLanes({ target, root }); // a separate concert, as from another process
		await expect(later.extend("c1.build", "c2.fix")).rejects.toThrow(
			/only versions of its own concert/,
		);
		const lane = await later.fork("c1.build", "c2.fix");
		expect(readFileSync(join(lane.dir, "a.txt"), "utf8")).toBe("v1\n");
		writeFileSync(join(lane.dir, "c.txt"), "c\n");
		await lane.seal();

		const cs = await later.changeset("c2.fix");
		const applied = applyToBase(target, cs.base, cs.patches);
		expect(readFileSync(join(applied, "a.txt"), "utf8")).toBe("v1\n");
		expect(readFileSync(join(applied, "c.txt"), "utf8")).toBe("c\n");
		// The earlier concert's lane is still there to be extended by its own concert.
		await earlier.extend("c1.build", "c1.fix");
	});

	test("ids are checked: a version needs a concert id without `.` and a node instance id", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		for (const bad of ["nodot", ".n", "c."])
			await expect(lanes.fresh("main", bad)).rejects.toThrow(/not a version/);
		const odd = await lanes.fresh("main", "c1.parMap[0]/fix..x ~*");
		await odd.seal();
		expect(
			(await lanes.fork("c1.parMap[0]/fix..x ~*", "c1.n")).dir,
		).toBeString();
	});

	test("an unknown or unsealed version cannot be forked or extended", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		await lanes.fresh("main", "c1.open");
		await expect(lanes.fork("c1.open", "c1.x")).rejects.toThrow(/unknown/);
		await expect(lanes.extend("c1.nope", "c1.y")).rejects.toThrow(/unknown/);
	});
});

// Atime is left out: taking the snapshot reads each file, which can change it.
function snapshot(dir: string): string[] {
	const out: string[] = [];
	const walk = (p: string) => {
		const s = lstatSync(p, { bigint: true });
		const what = s.isSymbolicLink()
			? `link:${readlinkSync(p)}`
			: s.isFile()
				? `file:${new Bun.CryptoHasher("sha256").update(readFileSync(p)).digest("hex")}`
				: "dir";
		out.push(
			`${relative(dir, p)} ${what} ${s.mode} ${s.size} ${s.ino} ${s.mtimeNs} ${s.ctimeNs}`,
		);
		if (s.isDirectory())
			for (const e of readdirSync(p).sort()) walk(join(p, e));
	};
	walk(dir);
	return out;
}

describe("apply", () => {
	const read = (lane: Lane, f: string) =>
		readFileSync(join(lane.dir, f), "utf8");

	type Edits = Record<string, string | null>;
	const write = (lane: Lane, edits: Edits) => {
		for (const [f, text] of Object.entries(edits))
			if (text === null) rmSync(join(lane.dir, f));
			else writeFileSync(join(lane.dir, f), text);
	};

	// A toy target with `root` committed on main, `c1.root` sealed unchanged from it, and one fork of it per entry of
	// `edits`; returns the lanes and the forks' changesets.
	async function forks(root: Record<string, string>, ...edits: Edits[]) {
		const target = toyTarget();
		for (const [f, text] of Object.entries(root))
			writeFileSync(join(target, f), text);
		git(target, "add", "-A");
		git(target, "commit", "-q", "--allow-empty", "-m", "root");
		const lanes = openLanes({ target, root: tmp("root") });
		await (await lanes.fresh("main", "c1.root")).seal();
		const out = [];
		for (const [i, files] of edits.entries()) {
			const lane = await lanes.fork("c1.root", `c1.f${i}`);
			write(lane, files);
			await lane.seal();
			out.push(await lanes.changeset(`c1.f${i}`));
		}
		return { lanes, css: out };
	}

	test("3way merges forks changing different files or lines apart into one version, whose changeset applies to a fresh lane", async () => {
		const { lanes, css } = await forks(
			{ "c.txt": "1\n2\n3\n" },
			{ "a.txt": "a2\n", "c.txt": "one\n2\n3\n" },
			{ "b.txt": "b2\n", "c.txt": "1\n2\nthree\n" },
		);

		const merge = await lanes.fork("c1.root", "c1.merge");
		expect(await merge.apply(css[0] as Changeset)).toEqual([]);
		expect(await merge.apply(css[1] as Changeset)).toEqual([]);
		await merge.seal();

		const fresh = await lanes.fresh("main", "c2.replay");
		await fresh.apply(await lanes.changeset("c1.merge"));
		expect(["a.txt", "b.txt", "c.txt"].map((f) => read(fresh, f))).toEqual([
			"a2\n",
			"b2\n",
			"one\n2\nthree\n",
		]);
	});

	test.each([
		{
			name: "same lines, leaving markers",
			root: {},
			edits: [{ "a.txt": "left\n" }, { "a.txt": "right\n" }],
			conflicts: ["a.txt"],
			holds: {
				"a.txt":
					/^<<<<<<< [\s\S]*left[\s\S]*=======[\s\S]*right[\s\S]*>>>>>>> /,
			},
		},
		{
			name: "delete/modify of a non-ASCII name",
			root: { "ñ.txt": "n\n" },
			edits: [{ "ñ.txt": "n2\n" }, { "ñ.txt": null }],
			conflicts: ["ñ.txt"],
			holds: { "ñ.txt": /^n2\n$/ },
		},
		{
			name: "modify/rename",
			root: { "r.txt": "1\n2\n3\n4\n5\n" },
			edits: [
				{ "r.txt": "one\n2\n3\n4\n5\n" },
				{ "r.txt": null, "moved.txt": "uno\n2\n3\n4\n5\n" },
			],
			conflicts: ["moved.txt"],
			holds: { "moved.txt": /^<<<<<<< [\s\S]*one[\s\S]*uno/, "r.txt": null },
		},
	] as {
		name: string;
		root: Record<string, string>;
		edits: Edits[];
		conflicts: string[];
		holds: Record<string, RegExp | null>;
	}[])(
		"3way merges a conflicting changeset ($name), names the files and seals it with the markers",
		async ({ root, edits, conflicts, holds }) => {
			const { lanes, css } = await forks(root, ...edits);

			const merge = await lanes.fork("c1.root", "c1.merge");
			expect(await merge.apply(css[0] as Changeset)).toEqual([]);
			expect(await merge.apply(css[1] as Changeset)).toEqual(conflicts);
			await merge.seal();

			const sealed = await lanes.fork("c1.merge", "c1.resolve");
			const wrong = Object.entries(holds).filter(([f, text]) => {
				const present = existsSync(join(sealed.dir, f));
				const held = present && (text === null || text.test(read(sealed, f)));
				return held !== (text !== null);
			});
			expect(wrong.map(([f]) => f)).toEqual([]);
			expect(read(sealed, "b.txt")).toBe("b\n");
		},
	);

	test.each([
		{ name: "same lines", left: "left\n2\n3\n", right: "right\n2\n3\n" },
		{ name: "lines apart", left: "one\n2\n3\n", right: "1\n2\nthree\n" },
	])(
		"clean refuses a patch that does not apply cleanly ($name) and leaves the lane as it was",
		async ({ left, right }) => {
			const { lanes, css } = await forks(
				{ "c.txt": "1\n2\n3\n" },
				{ "c.txt": left },
				{ "c.txt": right },
			);

			const merge = await lanes.fork("c1.root", "c1.merge");
			const agent: Edits = {
				"b.txt": "agent\n",
				"untracked.txt": "u\n",
				".gitignore": "*.log\n",
				"scratch.log": "s\n",
			};
			expect(await merge.apply(css[0] as Changeset, "clean")).toEqual([]);
			write(merge, agent);
			expect(await merge.apply(css[1] as Changeset, "clean")).toEqual([
				"c.txt",
			]);
			expect(read(merge, "c.txt")).toBe(left);
			expect(
				Object.entries(agent)
					.filter(([f, text]) => read(merge, f) !== (text ?? ""))
					.map(([f]) => f),
			).toEqual([]);
		},
	);

	test.each([
		{ strategy: "clean", left: "one\n2\n3\n4\n5\n" },
		{ strategy: "3way", left: null },
	] as const)(
		"$strategy names both paths of a rename it refuses",
		async ({ strategy, left }) => {
			const { lanes, css } = await forks(
				{ "ñ.txt": "1\n2\n3\n4\n5\n" },
				{ "ñ.txt": left },
				{ "ñ.txt": null, "ü.txt": "uno\n2\n3\n4\n5\n" },
			);

			const merge = await lanes.fork("c1.root", "c1.merge");
			expect(await merge.apply(css[0] as Changeset, strategy)).toEqual([]);
			const refused = await merge.apply(css[1] as Changeset, strategy);
			expect(refused.sort()).toEqual(["ñ.txt", "ü.txt"]);
		},
	);

	test("a refused changeset leaves a nested repository in place of a tracked file", async () => {
		const { lanes, css } = await forks({}, { "a.txt": "incoming\n" });
		const [changeset] = css;
		if (!changeset) throw new Error("missing incoming changeset");
		const lane = await lanes.fork("c1.root", "c1.merge");
		const sub = join(lane.dir, "a.txt");
		rmSync(sub);
		git(lane.dir, "init", "-q", "a.txt");
		writeFileSync(join(sub, "loose.txt"), "keep me\n");

		await expect(lane.apply(changeset, "clean")).resolves.toEqual(["a.txt"]);
		expect(existsSync(join(sub, ".git", "HEAD"))).toBe(true);
		expect(readFileSync(join(sub, "loose.txt"), "utf8")).toBe("keep me\n");
	});

	test("unusable input throws and leaves the lane as it was", async () => {
		const { lanes } = await forks({}, { "a.txt": "a2\n", "new.txt": "n\n" });
		const good = await lanes.changeset("c1.f0");
		const merge = await lanes.fork("c1.root", "c1.merge");
		const garbage = { base: good.base, patches: ["not a patch\n"] };
		const unknownBase = { base: "0".repeat(40), patches: good.patches };

		for (const bad of [garbage, unknownBase])
			await expect(merge.apply(bad)).rejects.toThrow(
				/^c1\.merge: the changeset cannot be applied/,
			);
		expect(read(merge, "a.txt")).toBe("a\n");
		expect(existsSync(join(merge.dir, "new.txt"))).toBe(false);
	});
});

describe("the target", () => {
	test("is byte-identical after lanes are cut, forked, extended, sealed, turned into changesets and pruned", async () => {
		const target = toyTarget();
		writeFileSync(join(target, "wip.txt"), "the operator's uncommitted work\n");
		const before = snapshot(target);
		expect(before.some((l) => l.startsWith(".git/objects/"))).toBe(true);

		const lanes = openLanes({ target, root: tmp("root") });
		const a = await lanes.fresh("main~1", "c1.a");
		writeFileSync(join(a.dir, "a.txt"), "changed\n");
		await a.seal();
		await (await lanes.fork("c1.a", "c1.b")).seal();
		const c = await lanes.extend("c1.a", "c1.c");
		writeFileSync(join(c.dir, "z.txt"), "z\n");
		await c.seal();
		await lanes.fresh("main", "c2.d"); // a second base is fetched
		const merged = await lanes.fresh("main~1", "c2.e");
		await merged.apply(await lanes.changeset("c1.c"));
		await lanes.commits("main^!", "main", "c2.f");
		await lanes.prune("c1");

		expect(snapshot(target)).toEqual(before);
	});
});

async function inSandbox(lane: Lane, script: string) {
	const p = bubblewrap.start({
		lane: lane.dir,
		readOnly: lane.readOnly,
		writable: lane.writable,
		argv: ["sh", "-c", script],
	});
	const out: string[] = [];
	for await (const l of p.stdout) out.push(l);
	return { out, code: (await p.exited).code };
}

describe("git inside a lane", () => {
	test.skipIf(!Bun.which("bwrap"))(
		"reads its own lane's history, writes its own git but never the store's, and sees no other lane",
		async () => {
			const target = toyTarget();
			const lanes = openLanes({ target, root: tmp("root") });
			const first = await lanes.fresh("main", "c1.build");
			writeFileSync(join(first.dir, "a.txt"), "built\n");
			await first.seal();
			for (const other of ["c1.other", "c2.else"]) {
				const l = await lanes.fresh("main~1", other);
				writeFileSync(join(l.dir, "secret.txt"), other);
				await l.seal();
			}
			await (await lanes.fork("c1.build", "c1.sibling")).seal();
			const lane = await lanes.extend("c1.build", "c1.fix");
			const objects = lane.readOnly[0]?.src ?? "";

			const { out, code } = await inSandbox(
				lane,
				`git status --porcelain 2>&1; echo "status=$?"
				git log --all --format='log %s'
				echo "refs=$(git for-each-ref | wc -l)"
				echo fixed > a.txt
				git diff | grep '^[-+][a-z]'
				git checkout -- a.txt && cat a.txt
				echo fixed > a.txt && echo hidden > hidden.txt && echo kept > b.txt
				git add -A && git commit -qm agent && git log -1 --format='commit %H %s'
				git log -1 --format='by %an <%ae>, %cn <%ce>'
				git update-ref refs/heads/x HEAD && echo "wrote ref"
				echo late > hidden.txt && git update-index --assume-unchanged hidden.txt
				rm b.txt && git update-index --skip-worktree b.txt
				echo "git sees: $(git status --porcelain | wc -l)"
				(touch "${objects}/x") 2>/dev/null && echo "WROTE store objects" || echo "DENIED store objects"
				test -e "${dirname(objects)}/refs" && echo "SEES store refs" || echo "no store refs"
				echo x > /lane/agent.txt`,
			);
			expect(code).toBe(0);
			const agent = out.find((l) => l.startsWith("commit "))?.split(" ")[1];
			expect(out.map((l) => (l.startsWith("commit ") ? "commit" : l))).toEqual([
				"status=0",
				"log c1.build",
				"log two",
				"log one",
				"refs=0",
				"-built",
				"+fixed",
				"built",
				"commit",
				"by maestro <maestro@localhost>, maestro <maestro@localhost>",
				"wrote ref",
				"git sees: 0",
				"DENIED store objects",
				"no store refs",
			]);

			// The seal records the working copy against the lane's commit, whatever the agent committed or hid from git.
			await lane.seal();
			const cs = await lanes.changeset("c1.fix");
			const applied = applyToBase(target, cs.base, cs.patches);
			expect(readFileSync(join(applied, "a.txt"), "utf8")).toBe("fixed\n");
			expect(readFileSync(join(applied, "agent.txt"), "utf8")).toBe("x\n");
			expect(readFileSync(join(applied, "hidden.txt"), "utf8")).toBe("late\n");
			expect(existsSync(join(applied, "b.txt"))).toBe(false);
			expect(cs.patches).toHaveLength(2);
			// The agent's commit never reaches the store.
			const inStore = Bun.spawnSync([
				"git",
				`--git-dir=${dirname(objects)}`,
				"cat-file",
				"-e",
				`${agent}^{commit}`,
			]);
			expect(agent).toMatch(/^[0-9a-f]{40}$/);
			expect(inStore.exitCode).not.toBe(0);

			// A reopened lane's git stands on the sealed commit, with nothing changed.
			const reopened = await lanes.extend("c1.fix", "c1.next");
			const status = await inSandbox(
				reopened,
				"git status --porcelain; git log -1 --format=%s",
			);
			expect(status.out).toEqual(["c1.fix"]);
		},
	);
});

describe("what the host seals", () => {
	test("a sparse lane seals a file the sparse set leaves out once it is present, and keeps the absent ones", async () => {
		const target = toyTarget();
		commitTo(target, { "keep/k": "k\n", "out/x": "x\n", "out/y": "y\n" });
		git(target, "clone", "-q", toyTarget(), "out/sub");
		git(target, "add", "out/sub");
		git(target, "commit", "-qm", "submodule");
		const lanes = openLanes({ target, root: tmp("root"), sparse: ["keep"] });
		const lane = await lanes.fresh("main", "c1.sparse");
		expect(existsSync(join(lane.dir, "out"))).toBe(false);
		expect(git(lane.dir, "config", "user.name")).toBe("maestro");
		mkdirSync(join(lane.dir, "out"));
		writeFileSync(join(lane.dir, "out", "x"), "outside\n");
		expect(await lane.changes()).toEqual(["out/x"]);
		await lane.seal();
		const cs = await lanes.changeset("c1.sparse");
		const applied = applyToBase(target, cs.base, cs.patches);
		expect(readFileSync(join(applied, "out", "x"), "utf8")).toBe("outside\n");
		expect(readFileSync(join(applied, "out", "y"), "utf8")).toBe("y\n");
	});

	test.each([
		[
			"hooks and config that would run a command",
			(gitdir: string, marker: string, _victim: string) => {
				mkdirSync(join(gitdir, "hooks"), { recursive: true });
				for (const hook of [
					"pre-commit",
					"post-checkout",
					"post-index-change",
				]) {
					writeFileSync(
						join(gitdir, "hooks", hook),
						`#!/bin/sh\ntouch ${marker}\n`,
					);
					chmodSync(join(gitdir, "hooks", hook), 0o755);
				}
				writeFileSync(
					join(gitdir, "config"),
					`[core]\n\tfsmonitor = touch ${marker}\n\tworktree = ${dirname(marker)}\n\thooksPath = hooks\n`,
				);
			},
		],
		[
			"alternates that name another object store",
			(gitdir: string, _marker: string, victim: string) =>
				writeFileSync(
					join(gitdir, "objects", "info", "alternates"),
					`${victim}\n`,
				),
		],
		[
			"links planted at its HEAD, index, config and objects",
			(gitdir: string, _marker: string, victim: string) => {
				for (const f of ["HEAD", "index", "config", "objects"]) {
					rmSync(join(gitdir, f), { recursive: true, force: true });
					symlinkSync(join(victim, "file"), join(gitdir, f));
				}
			},
		],
		[
			"a directory with its permissions taken away",
			(gitdir: string, _marker: string, _victim: string) => {
				mkdirSync(join(gitdir, "trap", "in"), { recursive: true });
				chmodSync(join(gitdir, "trap"), 0);
			},
		],
		[
			"the directory itself swapped for a link",
			(gitdir: string, _marker: string, victim: string) => {
				rmSync(gitdir, { recursive: true });
				symlinkSync(victim, gitdir);
			},
		],
	])(
		"what a sandbox leaves in the lane's git directory, %s, is never run, read or followed at seal or reopen",
		async (_name, plant) => {
			const target = toyTarget();
			const lanes = openLanes({ target, root: tmp("root") });
			const marker = join(tmp("marker"), "ran");
			const victim = tmp("victim");
			writeFileSync(join(victim, "file"), "kept\n");
			const lane = await lanes.fresh("main", "c1.plant");
			writeFileSync(join(lane.dir, "a.txt"), "planted\n");
			plant(lane.writable[0]?.src ?? "", marker, victim);

			await lane.seal();
			const next = await lanes.extend("c1.plant", "c1.next");
			writeFileSync(join(next.dir, "c.txt"), "c\n");
			expect(await next.changes()).toEqual(["c.txt"]);
			await next.seal();

			expect(existsSync(marker)).toBe(false);
			expect(readdirSync(victim)).toEqual(["file"]);
			expect(readFileSync(join(victim, "file"), "utf8")).toBe("kept\n");
			const cs = await lanes.changeset("c1.next");
			const applied = applyToBase(target, cs.base, cs.patches);
			expect(readFileSync(join(applied, "a.txt"), "utf8")).toBe("planted\n");
			expect(readFileSync(join(applied, "c.txt"), "utf8")).toBe("c\n");
			// The reopened lane's git directory is the host's again.
			const gitdir = next.writable[0]?.src ?? "";
			expect(lstatSync(gitdir).isDirectory()).toBe(true);
			expect(
				readFileSync(join(gitdir, "objects", "info", "alternates"), "utf8"),
			).toBe(`${next.readOnly[0]?.src}\n`);
			expect(existsSync(join(gitdir, "hooks"))).toBe(false);
		},
	);

	test("a .git the agent plants or redirects is never run, never sealed, and is restored on extend", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		const marker = join(tmp("marker"), "ran");
		const evil = `[core]\n\tfsmonitor = touch ${marker}\n\thooksPath = hooks\n`;

		const planted = await lanes.fresh("main", "c1.planted");
		rmSync(join(planted.dir, ".git"));
		mkdirSync(join(planted.dir, ".git", "hooks"), { recursive: true });
		writeFileSync(join(planted.dir, ".git", "config"), evil);
		writeFileSync(join(planted.dir, ".git", "HEAD"), "ref: refs/heads/x\n");
		writeFileSync(join(planted.dir, "f.txt"), "f\n");
		await planted.seal();

		const redirected = await lanes.fresh("main", "c1.redirected");
		const fake = join(redirected.dir, "fake");
		mkdirSync(join(fake, "objects"), { recursive: true });
		mkdirSync(join(fake, "refs"));
		writeFileSync(join(fake, "HEAD"), "ref: refs/heads/x\n");
		writeFileSync(join(fake, "config"), evil);
		writeFileSync(join(redirected.dir, ".git"), `gitdir: ${fake}\n`);
		await redirected.seal();

		expect(existsSync(marker)).toBe(false);
		const planted_ = (await lanes.changeset("c1.planted")).patches.join("");
		expect(planted_).toContain("f.txt");
		expect(planted_).not.toContain(".git/");
		const next = await lanes.extend("c1.redirected", "c1.next");
		expect(readFileSync(join(next.dir, ".git"), "utf8")).toBe(
			`gitdir: ${next.writable[0]?.src}\n`,
		);
	});

	test("a lane made before the host kept its own index takes its git directory's as the host's on extend", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		const old = await lanes.fresh("main", "c1.old");
		writeFileSync(join(old.dir, "c.txt"), "c\n");
		await old.seal();
		rmSync(join(dirname(old.dir), "host"), { recursive: true });
		const next = await lanes.extend("c1.old", "c1.next");
		expect(await next.changes()).toEqual([]);
		writeFileSync(join(next.dir, "d.txt"), "d\n");
		expect(await next.changes()).toEqual(["d.txt"]);
	});

	test("the lane's .gitattributes cannot change the bytes sealed or checked out", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		const lane = await lanes.fresh("main", "c1.attrs");
		writeFileSync(
			join(lane.dir, ".gitattributes"),
			"* text eol=crlf ident working-tree-encoding=UTF-16\n",
		);
		writeFileSync(join(lane.dir, "x.txt"), "$Id$\nline\n");
		await lane.seal();

		const patch = (await lanes.changeset("c1.attrs")).patches.join("");
		expect(patch).toContain("+$Id$\n+line\n");
		const fork = await lanes.fork("c1.attrs", "c1.copy");
		expect(readFileSync(join(fork.dir, "x.txt"), "utf8")).toBe("$Id$\nline\n");
	});

	test("a symlink is sealed as its path, never the content it points to", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		const lane = await lanes.fresh("main", "c1.link");
		symlinkSync("/etc/passwd", join(lane.dir, "link"));
		await lane.seal();
		const patch = (await lanes.changeset("c1.link")).patches.join("");
		expect(patch).toContain("new file mode 120000");
		expect(patch).toContain("+/etc/passwd");
		expect(patch).not.toContain("root:");
	});

	test("changes and seal run no command that a nested repository's config names", async () => {
		const source = toyTarget();
		const target = toyTarget();
		git(target, "clone", "-q", source, "sub");
		git(target, "add", "sub");
		git(target, "commit", "-qm", "submodule");
		const lane = await openLanes({ target, root: tmp("root") }).fresh(
			"main",
			"c1.nested",
		);
		const marker = join(tmp("marker"), "ran");
		// git reads a nested repository's status only while its HEAD is the commit the index holds.
		const nested = (name: string) => {
			git(lane.dir, "clone", "-q", source, name);
			git(
				join(lane.dir, name),
				"config",
				"core.fsmonitor",
				`touch '${marker}'`,
			);
		};
		nested("sub");
		nested("made");
		// A name that is not UTF-8.
		renameSync(
			join(lane.dir, "made"),
			Buffer.concat([Buffer.from(`${lane.dir}/made`), Buffer.from([0xff])]),
		);

		await lane.changes();
		await expect(lane.seal()).rejects.toThrow(/nested repository at made/);
		expect(existsSync(marker)).toBe(false);
	});

	test("records a submodule's new commit, which seal refuses, its removal, and a symlink put where its parent was", async () => {
		const source = toyTarget();
		const target = toyTarget();
		for (const name of ["moved", "gone", "deps/linked"])
			git(target, "clone", "-q", source, name);
		git(target, "add", "moved", "gone", "deps/linked");
		git(target, "commit", "-qm", "submodules");
		const lane = await openLanes({ target, root: tmp("root") }).fresh(
			"main",
			"c1.moves",
		);
		rmSync(join(lane.dir, "moved"), { recursive: true });
		git(lane.dir, "clone", "-q", source, "moved");
		commitTo(join(lane.dir, "moved"), { "c.txt": "c\n" });
		const head = git(join(lane.dir, "moved"), "rev-parse", "HEAD");
		rmSync(join(lane.dir, "gone"), { recursive: true });
		rmSync(join(lane.dir, "deps"), { recursive: true });
		symlinkSync("a.txt", join(lane.dir, "deps"));

		expect((await lane.changes()).sort()).toEqual([
			"deps",
			"deps/linked",
			"gone",
			"moved",
		]);
		// A gitlink among the changes is refused as a nested repository, so the moved one is read from the changeset.
		const patch = (await lane.changeset()).patches.join("");
		expect(patch).toContain(`+Subproject commit ${head}`);
		await expect(lane.seal()).rejects.toThrow("nested repository at moved;");
	});

	test.each([
		{ state: "with a commit", committed: true },
		{ state: "with no commit", committed: false },
	])(
		"a nested repository $state is listed, left out of the changeset and refused until its .git is removed",
		async ({ committed }) => {
			const target = toyTarget();
			const lanes = openLanes({ target, root: tmp("root") });
			const lane = await lanes.fresh("main", "c1.nested");
			const name = "sub café";
			const sub = join(lane.dir, name);
			git(lane.dir, "init", "-q", name);
			writeFileSync(join(sub, "s.txt"), "s\n");
			if (committed) {
				git(sub, "add", "s.txt");
				git(sub, "commit", "-qm", "s");
			}
			writeFileSync(join(lane.dir, "a.txt"), "edited\n");
			writeFileSync(
				join(lane.dir, ".gitmodules"),
				'[submodule "sub"]\n\tpath = sub café\n\turl = ./sub\n\tignore = all\n',
			);
			await expect(lane.changes()).resolves.toEqual(
				expect.arrayContaining([name, "a.txt"]),
			);
			await expect(lane.seal()).rejects.toThrow(
				"nested repository at sub café;",
			);
			const { base, patches } = await lane.changeset();
			const applied = applyToBase(target, base, patches);
			expect(readFileSync(join(applied, "a.txt"), "utf8")).toBe("edited\n");
			expect(git(applied, "ls-tree", "HEAD", "--", name)).toBe("");

			rmSync(join(sub, ".git"), { recursive: true });
			await expect(lane.seal()).resolves.toBe("c1.nested");
			const fork = await lanes.fork("c1.nested", "c1.copy");
			expect(readFileSync(join(fork.dir, name, "s.txt"), "utf8")).toBe("s\n");
		},
	);

	test("a nested repository replacing a tracked file is listed and refused, and the changeset deletes the file", async () => {
		const target = toyTarget();
		const lane = await openLanes({ target, root: tmp("root") }).fresh(
			"main",
			"c1.nested",
		);
		rmSync(join(lane.dir, "a.txt"));
		git(lane.dir, "init", "-q", "a.txt");
		writeFileSync(join(lane.dir, "a.txt", "loose.txt"), "loose\n");

		await expect(lane.changes()).resolves.toEqual(["a.txt"]);
		await expect(lane.seal()).rejects.toThrow("nested repository at a.txt;");
		const { base, patches } = await lane.changeset();
		const applied = applyToBase(target, base, patches);
		expect(git(applied, "ls-tree", "HEAD", "--", "a.txt")).toBe("");
	});
});

test("a seal ends when a pipe in the lane keeps git waiting, and names the lane", async () => {
	const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
	const lane = await lanes.fresh("main", "c1.pipe");
	expect(Bun.spawnSync(["mkfifo", join(lane.dir, ".gitignore")]).exitCode).toBe(
		0,
	);
	const { timeout } = AbortSignal;
	using _ = spyOn(AbortSignal, "timeout").mockImplementation(() =>
		timeout.call(AbortSignal, 100),
	);

	await expect(lane.seal()).rejects.toThrow("c1.pipe");
	await expect(lanes.read("c1.pipe", "c1.r")).rejects.toThrow();
});

describe("changed", () => {
	const READING = new AbortController().signal;
	const NONE = { files: 0, added: 0, removed: 0 };

	test("counts a lane from the commit it was last opened at, extended lanes too, and no lane opened to read or before the time given", async () => {
		const target = toyTarget();
		const lanes = openLanes({ target, root: tmp("root") });
		const commit = git(target, "rev-parse", "main");
		const base = git(target, "rev-parse", "main~1");
		const a = await lanes.fresh("main", "c1.a");
		expect(await lanes.changed("c1.a", 0, READING)).toEqual(NONE);
		await lanes.fresh({ kind: "start", commit, base }, "c1.s");
		expect(await lanes.changed("c1.s", 0, READING)).toEqual(NONE);
		writeFileSync(join(a.dir, "a.txt"), "a2\nmore\n");
		await a.seal();
		await lanes.read("c1.a", "c1.r");
		const fork = await lanes.fork("c1.a", "c1.f");
		writeFileSync(join(fork.dir, "f.txt"), "f\n");
		const b = await lanes.extend("c1.a", "c1.b");
		expect(await lanes.changed("c1.b", 0, READING)).toEqual(NONE);
		rmSync(join(b.dir, "a.txt"));

		expect(await lanes.changed("c1.b", 0, READING)).toEqual({
			files: 1,
			added: 0,
			removed: 2,
		});
		expect(await lanes.changed("c1.f", 0, READING)).toEqual({
			files: 1,
			added: 1,
			removed: 0,
		});
		expect(await lanes.changed("c1.r", 0, READING)).toBeUndefined();
		expect(
			await lanes.changed("c1.b", Date.now() + 60_000, READING),
		).toBeUndefined();
		await lanes.extend("c1.a", "c1.b");
		expect(await lanes.changed("c1.b", 0, READING)).toEqual(NONE);
	});

	test("counts a binary file and a new repository with no commit as files with no lines, leaves an ignored file out, and adds nothing to the store", async () => {
		const root = tmp("root");
		const lanes = openLanes({ target: toyTarget(), root });
		const lane = await lanes.fresh("main", "c1.a");
		writeFileSync(join(lane.dir, "big.bin"), new Uint8Array(64));
		writeFileSync(join(lane.dir, ".gitignore"), "skipped\n");
		writeFileSync(join(lane.dir, "skipped"), "x\n");
		git(lane.dir, "init", "-q", "made");
		writeFileSync(join(lane.dir, "made", "loose.txt"), "x\n");
		const stored = () => readdirSync(root, { recursive: true }).sort();
		const before = stored();

		expect(await lanes.changed("c1.a", 0, READING)).toEqual({
			files: 3,
			added: 1,
			removed: 0,
		});
		expect(stored()).toEqual(before);

		git(join(lane.dir, "made"), "add", "loose.txt");
		git(join(lane.dir, "made"), "commit", "-qm", "loose");
		await lane.changes();
		expect(await lanes.changed("c1.a", 0, READING)).toEqual({
			files: 3,
			added: 1,
			removed: 0,
		});
	});

	test("counts text lines even when the lane's attributes turn off diff", async () => {
		const lanes = openLanes({ target: toyTarget(), root: tmp("root") });
		const lane = await lanes.fresh("main", "c1.a");
		writeFileSync(join(lane.dir, ".gitattributes"), "* -diff\n");
		writeFileSync(join(lane.dir, "a.txt"), "a\nmore\n");

		expect(await lanes.changed("c1.a", 0, READING)).toEqual({
			files: 2,
			added: 2,
			removed: 0,
		});
	});

	test("counts no change for a submodule marked ignored after it returns to its opening state", async () => {
		const source = toyTarget();
		const target = toyTarget();
		git(target, "clone", "-q", source, "sub");
		commitTo(target, {
			".gitmodules":
				'[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n',
		});
		const lanes = openLanes({ target, root: tmp("root") });
		const lane = await lanes.fresh("main", "c1.a");
		git(lane.dir, "clone", "-q", source, "sub");
		const sub = join(lane.dir, "sub");
		commitTo(sub, { "new.txt": "new\n" });
		expect(await lane.changes()).toEqual(["sub"]);
		rmSync(sub, { recursive: true });
		mkdirSync(sub);

		expect(await lanes.changed("c1.a", 0, READING)).toEqual(NONE);
	});

	test("counts a file the host staged by what it holds now, and one staged before git ignored it", async () => {
		const target = toyTarget();
		commitTo(target, { "kept.bin": "\0kept" });
		const lanes = openLanes({ target, root: tmp("root") });
		const lane = await lanes.fresh("main", "c1.a");
		const file = join(lane.dir, "kept.bin");
		const opened = readFileSync(file);
		writeFileSync(file, "\0staged");
		writeFileSync(join(lane.dir, "made.txt"), "x\n");
		expect((await lane.changes()).sort()).toEqual(["kept.bin", "made.txt"]);
		writeFileSync(file, opened);
		writeFileSync(join(lane.dir, ".gitignore"), "*\n");
		expect(await lanes.changed("c1.a", 0, READING)).toEqual({
			files: 1,
			added: 1,
			removed: 0,
		});
	});

	test("counts a file present though the sparse set leaves it out, and none that is absent", async () => {
		const target = toyTarget();
		commitTo(target, {
			"in/i.txt": "i\n",
			"out/o.txt": "o\n",
			"out/p.txt": "p\n",
		});
		const lanes = openLanes({ target, root: tmp("root"), sparse: ["in"] });
		const lane = await lanes.fresh("main", "c1.a");
		mkdirSync(join(lane.dir, "out"));
		writeFileSync(join(lane.dir, "out/o.txt"), "o\nmore\n");
		expect(await lanes.changed("c1.a", 0, READING)).toEqual({
			files: 1,
			added: 1,
			removed: 0,
		});
	});

	test("counts the files of a directory replaced by a link to one it may not search as removed", async () => {
		const target = toyTarget();
		commitTo(target, { "d/x": "x\n", "d/y": "y\n" });
		const lanes = openLanes({ target, root: tmp("root") });
		const lane = await lanes.fresh("main", "c1.a");
		const shut = tmp("shut");
		rmSync(join(lane.dir, "d"), { recursive: true });
		symlinkSync(shut, join(lane.dir, "d"));
		chmodSync(shut, 0);
		try {
			expect(await lanes.changed("c1.a", 0, READING)).toEqual({
				files: 3,
				added: 1,
				removed: 2,
			});
		} finally {
			chmodSync(shut, 0o700);
		}
	});

	test("counts a new file whose name is not ASCII, and neither a binary file with a new timestamp nor a file under a directory it may not search", async () => {
		const target = toyTarget();
		commitTo(target, { "shut/kept.txt": "kept\n", "kept.bin": "\0kept" });
		const lanes = openLanes({ target, root: tmp("root") });
		const lane = await lanes.fresh("main", "c1.a");
		writeFileSync(join(lane.dir, "né.txt"), "x\n");
		utimesSync(join(lane.dir, "kept.bin"), 1, 1);
		const shut = join(lane.dir, "shut");
		chmodSync(shut, 0);
		try {
			expect(await lanes.changed("c1.a", 0, READING)).toEqual({
				files: 1,
				added: 1,
				removed: 0,
			});
		} finally {
			chmodSync(shut, 0o700);
		}
	});
});

describe("prune and disk use", () => {
	test.each([
		["loose refs", []],
		["packed refs", ["pack-refs", "--all"]],
		["a reftable", ["refs", "migrate", "--ref-format=reftable"]],
	])(
		"prune removes a concert's lanes and versions from %s and reports the space freed; other concerts keep theirs",
		async (_, stored) => {
			const target = toyTarget();
			const root = tmp("root");
			const lanes = openLanes({ target, root });
			const a = await lanes.fresh("main", "c1.a");
			writeFileSync(join(a.dir, "big.bin"), new Uint8Array(256 * 1024).fill(7));
			await a.seal();
			const b = await lanes.fork("c1.a", "c2.b");
			writeFileSync(join(b.dir, "b.txt"), "b\n");
			await b.seal();

			if (stored.length > 0) git(gitDirOf(root), ...stored);

			const used = await lanes.diskUse("c1");
			expect(used).toBeGreaterThan(256 * 1024);
			expect(await lanes.prune("c1")).toBe(used);

			expect(existsSync(a.dir)).toBe(false);
			expect(await lanes.diskUse("c1")).toBe(0);
			await expect(lanes.fork("c1.a", "c2.x")).rejects.toThrow(/unknown/);
			expect(await lanes.prune("c1")).toBe(0);
			// The later concert's lane and changeset survive, including what it forked from the pruned one.
			expect(existsSync(b.dir)).toBe(true);
			const cs = await lanes.changeset("c2.b");
			const applied = applyToBase(target, cs.base, cs.patches);
			expect(readFileSync(join(applied, "big.bin")).length).toBe(256 * 1024);
		},
	);
});
