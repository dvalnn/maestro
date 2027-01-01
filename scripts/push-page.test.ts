import { afterEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { transcript, until } from "@maestro/transcript";
import { pagesFixture } from "./factory/test-support";
import { pushPage } from "./push-page";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function operator(name: string) {
	const dir = mkdtempSync(join(tmpdir(), "push-page-"));
	dirs.push(dir);
	const fixture = pagesFixture(dir);
	const page = join(dir, name);
	writeFileSync(page, "<p>The day's digest</p>\n");
	const push = (settings?: Record<string, string>) =>
		fixture.run("scripts/push-page.ts", [page], settings);
	return { ...fixture, page, push };
}

test("an operator pushes only the day's page as the tour manager and an identical page adds no commit", () => {
	const t = operator("2027-01-02.html");
	const before = t.site("rev-parse", t.branch);
	const pushed = t.push();
	expect(pushed.code, pushed.err).toBe(0);
	expect(pushed.out.trim()).not.toBe("");
	expect(t.site("rev-parse", `${t.branch}^`)).toBe(before);
	expect(t.site("diff", "--name-only", before, t.branch)).toBe(
		"site/maestro-2027-01-02.html",
	);
	expect(t.site("log", "-1", "--format=%an <%ae>%n%cn <%ce>", t.branch)).toBe(
		"Tour Manager <tour@example.test>\nTour Manager <tour@example.test>",
	);
	expect(t.site("show", `${t.branch}:site/maestro-2027-01-02.html`)).toBe(
		"<p>The day's digest</p>",
	);
	const head = t.site("rev-parse", t.branch);
	const unchanged = t.push();
	expect(unchanged.code, unchanged.err).toBe(0);
	expect(unchanged.out.trim()).not.toBe("");
	expect(t.site("rev-parse", t.branch)).toBe(head);
});

const tourManager = {
	login: "t",
	name: "Tour Manager",
	email: "tour@example.test",
};

// A push that a contributor's commit overtakes.
async function overtaken() {
	const t = operator("2027-01-02.html");
	writeFileSync(join(t.checkout, "other.html"), "the concurrent update");
	let concurrent = "";
	// The account is read once the branch is fetched.
	const account = async () => {
		concurrent = t.upstream();
		return tourManager;
	};
	const { signal } = new AbortController();
	const pushed = pushPage(t.page, {
		env: t.settings,
		forge: { account },
		signal,
	});
	const reason = await pushed.then(
		() => undefined,
		(error: Error) => error.message,
	);
	return { reason, concurrent, head: t.site("rev-parse", t.branch) };
}

test("a push loses to a contributor who advances the branch during the push", async () => {
	const { reason, concurrent, head } = await overtaken();
	expect(reason).toBeDefined();
	expect(head).toBe(concurrent);
});

test("a push to a forge that hangs stops with the reason of its signal", async () => {
	const t = operator("2027-01-02.html");
	const hanging = join(dirname(t.key), "hanging");
	writeFileSync(
		join(t.remote, "hooks/pre-receive"),
		`#!/bin/sh\ntouch "${hanging}"\nsleep 3\n`,
		{ mode: 0o755 },
	);
	const stop = new AbortController();
	const pushed = pushPage(t.page, {
		env: t.settings,
		forge: { account: async () => tourManager },
		signal: stop.signal,
	});
	const reason = new Error("the time ran out");
	const stopped = until(() => existsSync(hanging)).then(() =>
		stop.abort(reason),
	);
	await expect(pushed).rejects.toBe(reason);
	await stopped;
});

test("a missing pages key stops the operator's push before contacting the forge", () => {
	const t = operator("2027-01-02.html");
	rmSync(t.key);
	writeFileSync(
		join(dirname(t.key), "ssh"),
		`#!/bin/sh\nprintf '%s\\n' SSH >> "\${0%/*}/forge-contacts"\nexit 1\n`,
		{ mode: 0o755 },
	);
	const result = t.push({
		...t.settings,
		MAESTRO_TM_PAGES_REPO: "ssh://git@forge.example/pages.git",
	});
	expect(result.code).not.toBe(0);
	expect(result.err).toContain(t.key);
	expect(existsSync(t.contacts)).toBe(false);
});

test.each(["digest.html", "2027-02-30.html", "2027-01-02"])(
	"an operator's file %s that is not named for a date is refused without a push",
	(name) => {
		const t = operator(name);
		const before = t.site("rev-parse", t.branch);
		const result = t.push();
		expect(result.code).not.toBe(0);
		expect(result.err).toContain(t.page);
		expect(t.site("rev-parse", t.branch)).toBe(before);
	},
);

test("the forge is offered the named key alone, and only by a host the machine already trusts", () => {
	const t = operator("2027-01-02.html");
	// ssh and the shell each read some of these characters as syntax.
	const key = join(dirname(t.key), "the owner's 100% key");
	renameSync(t.key, key);
	const ssh = Bun.which("ssh");
	const seen = join(dirname(t.key), "ssh-seen");
	// Real ssh says what it would do with the command line it was given, and connects nowhere.
	writeFileSync(
		join(dirname(t.key), "ssh"),
		`#!/bin/sh
printf "%s " "$@" > "${seen}-arguments"
${ssh} -G "$@" > "${seen}"
sed -n 's/^identityfile //p' "${seen}" | xargs cat > "${seen}-keys"
exit 1
`,
		{ mode: 0o755 },
	);
	const result = t.push({
		...t.settings,
		MAESTRO_TM_PAGES_REPO: "ssh://git@forge.example/pages.git",
		MAESTRO_TM_PAGES_KEY: `../${basename(key)}`,
	});
	expect(result.code).not.toBe(0);
	expect(readFileSync(`${seen}-keys`, "utf8")).toBe(readFileSync(key, "utf8"));
	const settings = readFileSync(seen, "utf8");
	// Only the arguments show this on a machine that has no SSH config.
	expect(readFileSync(`${seen}-arguments`, "utf8")).toContain("-F none ");
	expect(settings.split("\n")).toEqual(
		expect.arrayContaining([
			"identitiesonly yes",
			"identityagent none",
			"batchmode yes",
			"stricthostkeychecking true",
		]),
	);
});

test("with a signing key set by a relative path, the page's commit is signed", () => {
	const t = operator("2027-01-02.html");
	const signingKey = `../${basename(t.key)}`;
	const result = t.push({ ...t.settings, MAESTRO_TM_SIGNING_KEY: signingKey });
	expect(result.code, result.err).toBe(0);
	expect(t.site("cat-file", "commit", t.branch)).toContain(
		"BEGIN SSH SIGNATURE",
	);
});

test("the script says what it pushed, or why not", async () => {
	const t = operator("2027-01-02.html");
	const section = (
		args: string[],
		settings = t.settings as Record<string, string>,
	) => {
		const { out, err } = t.run("scripts/push-page.ts", args, {
			...settings,
			XDG_CONFIG_HOME: "/home/operator/.config",
		});
		const name = ["bun scripts/push-page.ts", ...args].join(" ");
		return { name, columns: 120, shown: `${out}${err}`.trimEnd() };
	};
	const page = "2027-01-02.html";
	writeFileSync(join(t.checkout, page), "<p>The day's digest</p>\n");
	const repoOnly = { MAESTRO_TM_PAGES_REPO: t.remote };
	const noKey = { ...t.settings, MAESTRO_TM_PAGES_KEY: "/nope/key" };
	const noBranch = { ...t.settings, MAESTRO_TM_PAGES_BRANCH: "gone" };
	const named = (moment: string, shown: ReturnType<typeof section>) => ({
		...shown,
		name: `${shown.name}, ${moment}`,
	});
	// What ssh itself says, as git passes it on.
	const sshSays = (...lines: string[]) => {
		writeFileSync(
			join(dirname(t.key), "ssh"),
			`#!/bin/sh\ncat >&2 <<'END'\n${lines.join("\n")}\nEND\nexit 255\n`,
			{ mode: 0o755 },
		);
		const key = "pages-key";
		writeFileSync(join(t.checkout, key), "");
		return section([page], {
			...t.settings,
			MAESTRO_TM_PAGES_REPO: "ssh://git@forge.example/pages.git",
			MAESTRO_TM_PAGES_KEY: key,
		});
	};
	const late = "2027-01-04.html";
	writeFileSync(join(t.checkout, late), "<p>A later day</p>\n");
	const hooked = (...lines: string[]) => {
		const hook = join(t.remote, "hooks/pre-receive");
		writeFileSync(hook, ["#!/bin/sh", ...lines, ""].join("\n"), {
			mode: 0o755,
		});
		const shown = section([late]);
		rmSync(hook);
		return shown;
	};
	const { reason } = await overtaken();
	await transcript(new URL("./transcripts/push-page.txt", import.meta.url), [
		section([page]),
		section(["digest.html"]),
		section([page, "2027-01-03.html"]),
		named("with the repository alone set", section([page], repoOnly)),
		named("with no key file", section([page], noKey)),
		named("with a branch the forge lacks", section([page], noBranch)),
		section(["2027-01-03.html"]),
		named(
			"with a host the machine does not know",
			sshSays(
				"No ED25519 host key is known for forge.example and you have requested strict checking.",
				"Host key verification failed.",
			),
		),
		named(
			"with a key the forge does not accept",
			sshSays("git@forge.example: Permission denied (publickey)."),
		),
		named(
			"with a key file that others can read",
			sshSays(
				"Permissions 0644 for 'key' are too open.",
				"This private key will be ignored.",
				'Load key "key": bad permissions',
				"git@forge.example: Permission denied (publickey).",
			),
		),
		named(
			"with a forge that is away",
			sshSays("ssh: connect to host forge.example port 22: Connection refused"),
		),
		{
			name: "the reason when another commit reaches the branch first",
			columns: 120,
			shown: reason ?? "",
		},
		named(
			"with another commit that lands while the forge takes the push",
			hooked(
				"read -r old new ref",
				"unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES",
				"export GIT_AUTHOR_NAME=o GIT_AUTHOR_EMAIL=o@x GIT_COMMITTER_NAME=o GIT_COMMITTER_EMAIL=o@x",
				'git update-ref "$ref" "$(git commit-tree -p "$old" -m other "$old^{tree}")"',
			),
		),
		named(
			"with a forge whose hook refuses the push",
			hooked(
				"echo 'Not allowed to push to protected branch site-days' >&2",
				"exit 1",
			),
		),
	]);
});
