import { afterEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { transcript, until } from "@maestro/transcript";
import { isSigned } from "./bump-harness";

test("a bump for an unsupported harness exits 2 and names pi and claude", () => {
	const run = Bun.spawnSync(["just", "bump-harness", "agy"], {
		cwd: resolve(import.meta.dir, ".."),
	});
	expect(run.exitCode).toBe(2);
	const words = run.stderr.toString().match(/[\w-]+/g);
	expect(words).toContain("pi");
	expect(words).toContain("claude");
});

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

const FORGE_TOKEN = "forge-token-1234";
const CLAUDE_TOKEN = "claude-token-1234";
const PIN = { pi: "1.11.0", claude: "2.1.357" };
const NEXT = { pi: "1.12.0", claude: "2.1.358" };
type Harness = keyof typeof PIN;
type Key = "key" | "other-key" | "openpgp" | "x509";
type Pins = Partial<Record<Harness | "just", string>>;

const configOf = ({ pi = PIN.pi, claude = PIN.claude, just = "1.0.0" }: Pins) =>
	`[tools]\njust = "${just}"\npi = "${pi}"\nclaude = "${claude}"\n`;

const DATE = "2026-12-10T00:00:00Z";
const GIT_ENV = {
	PATH: process.env.PATH,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_AUTHOR_NAME: "Renovate",
	GIT_AUTHOR_EMAIL: "bot@renovate",
	GIT_COMMITTER_NAME: "Renovate",
	GIT_COMMITTER_EMAIL: "bot@renovate",
	GIT_AUTHOR_DATE: DATE,
	GIT_COMMITTER_DATE: DATE,
};

function sh(cwd: string, ...command: string[]) {
	const ran = Bun.spawnSync(command, { cwd, env: GIT_ENV });
	if (ran.exitCode !== 0) throw new Error(`${command}: ${ran.stderr}`);
	return ran.stdout.toString().trim();
}

function write(root: string, files: Record<string, string>, mode?: number) {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text, { mode });
	}
}

// The forge as a bare repository, a checkout whose origin it is, and stand-ins for `mise` and `bun`. Each step logs
// itself, and runs `on.<step>` in bash when given.
function world(harness: Harness = "pi") {
	const root = mkdtempSync(join(tmpdir(), "bump-test-"));
	dirs.push(root);
	const at = (path: string) => join(root, path);
	for (const dir of ["bin", "remote", "scratch", "hooks", "log", "home"])
		mkdirSync(at(dir));
	const work = at("work");
	const remote = at("remote/o/r.git");
	sh(root, "git", "init", "-q", "--bare", "-b", "main", remote);
	sh(root, "git", "init", "-q", "-b", "main", work);
	sh(work, "git", "remote", "add", "origin", remote);
	sh(root, "git", "init", "-q", at("checkout"));
	const origin = "git@forge.test:o/r.git";
	sh(at("checkout"), "git", "remote", "add", "origin", origin);
	for (const key of ["key", "other-key"])
		sh(root, "ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", at(key));
	const branch = `renovate/${harness}-1.x`;
	const fixture = `packages/harness-${harness}/fixtures/${NEXT[harness]}/run.jsonl`;

	const signingWith = (key?: Key) => {
		if (key === "openpgp" || key === "x509") {
			const program = at(key === "x509" ? "bin/gpgsm" : "bin/gpg");
			return ["-c", `gpg.format=${key}`, "-c", `gpg.${key}.program=${program}`];
		}
		return key
			? ["-c", "gpg.format=ssh", "-c", `user.signingKey=${at(key)}`]
			: [];
	};
	const commit = (to: string, files: Record<string, string>, key?: Key) => {
		write(work, files);
		sh(work, "git", "add", "-A");
		const signing = signingWith(key);
		const how = ["commit", "-q", "-m", "x", ...(key ? ["-S"] : [])];
		sh(work, "git", ...signing, ...how);
		sh(work, "git", "push", "-q", "-f", "origin", `HEAD:refs/heads/${to}`);
		return sh(work, "git", "rev-parse", "HEAD");
	};
	commit("main", {
		"mise.toml": configOf({}),
		"bun.lock": "locked\n",
		"packages/harness-pi/fixtures/1.11.0/run.jsonl": "old pi\n",
		"packages/harness-claude/fixtures/2.1.357/run.jsonl": "old claude\n",
	});
	const login = {
		"github-copilot": { type: "oauth", access: "old-access", refresh: "gho-1" },
		openai: { type: "api_key", key: "openai-key-1" },
	};
	write(root, { "home/.pi/agent/auth.json": JSON.stringify(login) });
	const log = at("log");
	const stand = (name: string, body: string) =>
		write(at("bin"), { [name]: `#!/bin/bash\nset -e\n${body}\n` }, 0o755);
	const logged = `
echo "$step" >> ${log}/steps
{ env; cat "$HOME/.pi/agent/auth.json" 2>/dev/null || true; } > "${log}/$step.env"
{ command -v ${harness} || true; } > "${log}/$step.harness"
cp mise.toml "${log}/$step.toml"
[ ! -f "${at("hooks")}/$step" ] || . "${at("hooks")}/$step"`;
	stand(
		"mise",
		`dir="$HOME/.local/share/mise/installs/\${2/@//}"
if [ "$1" = bin-paths ]; then echo "$dir"; exit; fi
step=mise-install
echo "$*" > ${log}/mise.args
${logged}
mkdir -p "$dir"; printf '#!/bin/sh\\n' > "$dir/${harness}"; chmod +x "$dir/${harness}"`,
	);
	stand(
		"bun",
		`case "$*" in
  "install --frozen-lockfile") step=dependencies ;;
  scripts/record-fixtures.ts*) step=record; kept="$3" ;;
  test*) step=test; if [ "$MAESTRO_PI$MAESTRO_CLAUDE" ]; then step=live; fi ;;
esac
if [ $step = record ]; then
  rm -r packages/harness-${harness}/fixtures; mkdir -p ${dirname(fixture)}
  echo fresh > ${fixture}
fi
${logged}`,
	);
	// Another installed copy of the harness, and the ssh git reaches the forge's origin through.
	stand(harness, "exit 1");
	stand("ssh", `env >> ${log}/ssh.env\ncd ${at("remote")}\neval "\${@: -1}"`);
	// Verifiers whose keyring holds the key of every signature they are asked about.
	const verifier = (name: string, armor: string) =>
		stand(
			name,
			`case "$*" in
  *--verify*) printf '\\n[GNUPG:] GOODSIG 1 someone\\n' ;;
  *) cat > /dev/null
     printf '\\n[GNUPG:] SIG_CREATED \\n' >&2
     printf '%s\\n' '-----BEGIN ${armor}-----' '' x '-----END ${armor}-----' ;;
esac`,
		);
	verifier("gpg", "PGP SIGNATURE");
	verifier("gpgsm", "SIGNED MESSAGE");
	write(root, {
		gitconfig: `[url "${at("remote")}/"]\n\tinsteadOf = https://forge.test/\n`,
	});

	const headOf = (ref: string) =>
		sh(
			remote,
			"git",
			"for-each-ref",
			"--format=%(objectname)",
			`refs/heads/${ref}`,
		);

	const invocation = ({
		branches = [branch],
		env = {},
		commit,
		listed,
	}: {
		branches?: string[];
		env?: Record<string, string>;
		commit?: string;
		/** The head the forge lists for every PR, else each branch's own. */
		listed?: string;
	} = {}) => {
		const pulls = branches.map((ref, i) => ({
			number: 41 + i,
			head: { ref, sha: listed ?? headOf(ref) },
			base: { ref: "main" },
			additions: 1,
			deletions: 1,
			changed_files: 1,
		}));
		const script = `import { forge } from "../.maestro/forge.ts";
import { main } from "./bump-harness.ts";
import { appendFileSync } from "node:fs";
const send = async (url, init) => {
	const { pathname, searchParams } = new URL(url);
	appendFileSync("${log}/calls", (init.method ?? "GET") + " " + pathname + "\\n");
	const branch = pathname.split("/branches/")[1];
	if (branch) {
		const tip = Bun.spawnSync(["git", "-C", "${remote}", "rev-parse", branch]);
		return Response.json({ commit: { id: tip.stdout.toString().trim() } });
	}
	if (pathname.endsWith("/user"))
		return Response.json({ login: "tm", full_name: "Tour Manager", email: "tm@forge.test" });
	return Response.json(searchParams.get("page") === "1" ? ${JSON.stringify(pulls)} : []);
};
// The 30 minutes pass when a step sends USR2.
const { setTimeout } = globalThis;
globalThis.setTimeout = (work, ms, ...args) => {
	if (ms === 1_800_000) process.once("SIGUSR2", work);
	return setTimeout(work, ms, ...args);
};
const checkout = "${at("checkout")}";
process.exit(await main("${harness}", { forge: forge(process.env, send, checkout), checkout }, ${JSON.stringify(commit)}));`;
		return {
			cmd: [process.execPath, "-e", script],
			cwd: import.meta.dir,
			stdout: "pipe" as const,
			stderr: "pipe" as const,
			env: {
				PATH: `${at("bin")}:${process.env.PATH}`,
				HOME: at("home"),
				TMPDIR: at("scratch"),
				GIT_CONFIG_GLOBAL: at("gitconfig"),
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
				MAESTRO_TM_TOKEN: FORGE_TOKEN,
				MAESTRO_TM_SIGNING_KEY: at("key"),
				CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN,
				MAESTRO_PI_MODEL: "openai/gpt",
				...env,
			},
		};
	};
	const run = (options?: Parameters<typeof invocation>[0]) => {
		const ran = Bun.spawnSync(invocation(options));
		return {
			code: ran.exitCode,
			err: ran.stderr.toString(),
			all: `${ran.stderr}${ran.stdout}`,
		};
	};
	const read = (path: string) => {
		try {
			return readFileSync(at(path), "utf8");
		} catch {
			return "";
		}
	};
	return {
		run,
		start: () => Bun.spawn(invocation()),
		commit,
		read,
		fixture,
		// Opens the PR as Renovate does, with the pin alone unless `files` says otherwise.
		open: (files: Record<string, string> = {}, key?: Key) => {
			sh(work, "git", "checkout", "-q", "-B", "pr", "main");
			const pin = configOf({ [harness]: NEXT[harness] });
			return commit(branch, { "mise.toml": pin, ...files }, key);
		},
		// Gives the command's commit the same id in every run: a fixed key and a fixed date.
		fixCommits: () => {
			const seed = `302e020100300506032b657004220420${"01".repeat(32)}`;
			const der = Buffer.from(seed, "hex").toString("base64");
			const label = "PRIVATE KEY-----";
			const pem = `-----BEGIN ${label}\n${der}\n-----END ${label}\n`;
			rmSync(at("key"));
			write(root, { key: pem }, 0o600);
			write(root, { "key.pub": sh(root, "ssh-keygen", "-y", "-f", at("key")) });
			const dates = `GIT_AUTHOR_DATE=${DATE} GIT_COMMITTER_DATE=${DATE}`;
			stand("git", `${dates} exec ${Bun.which("git")} "$@"`);
		},
		// The forge takes the commit, then the time limit passes before it answers.
		limitAtPush: () => {
			write(at("hooks"), { live: `echo $PPID > ${at("pid")}` });
			const hook = `#!/bin/sh\nkill -USR2 $(cat ${at("pid")})\nsleep 60\n`;
			write(`${remote}/hooks`, { "post-receive": hook }, 0o755);
		},
		on: (step: string, script: string) =>
			write(at("hooks"), { [step]: script }),
		// What the run on `commit` recorded for the tick.
		result: (commit: string) =>
			JSON.parse(
				read(
					`home/.cache/maestro-factory/bumps/${harness}-${commit}/result.json`,
				) || "null",
			),
		steps: () => read("log/steps").split("\n").filter(Boolean),
		tip: (name = branch) => sh(remote, "git", "rev-parse", name),
		remote: (...args: string[]) => sh(remote, "git", ...args),
		work: (...args: string[]) => sh(work, "git", ...args),
		left: () => readdirSync(at("scratch")),
		path: at,
	};
}

const STEPS = ["mise-install", "dependencies", "record", "test", "live"];

test("a pi bump installs, records and tests the pinned release, then leaves one signed commit of the pin and the fixtures on the PR", () => {
	const w = world();
	w.open();
	expect(w.run().code).toBe(0);
	expect(w.steps()).toEqual(STEPS);
	expect(w.read("log/mise.args").trim()).toBe("install pi@1.12.0");
	expect(w.remote("rev-parse", `${w.tip()}^`)).toBe(w.tip("main"));
	expect(
		w
			.remote("diff", "--name-only", "--no-renames", "main", w.tip())
			.split("\n"),
	).toEqual([
		"mise.toml",
		"packages/harness-pi/fixtures/1.11.0/run.jsonl",
		w.fixture,
	]);
	expect(w.remote("show", `${w.tip()}:mise.toml`)).toBe(
		configOf({ pi: "1.12.0" }).trim(),
	);
	expect(w.remote("log", "-1", "--format=%an <%ae>|%cn <%ce>", w.tip())).toBe(
		"Tour Manager <tm@forge.test>|Tour Manager <tm@forge.test>",
	);
	const signers = w.path("signers");
	writeFileSync(signers, `* ${w.read("key.pub")}`);
	const trust = `gpg.ssh.allowedSignersFile=${signers}`;
	w.remote("-c", trust, "verify-commit", w.tip());
	expect(w.left()).toEqual([]);
	const calls = w.read("log/calls").trim().split("\n");
	expect(calls.filter((call) => !call.startsWith("GET "))).toEqual([]);
});

test("each step of a pi bump runs in a private home with the GitHub Copilot login alone, and starts the release it installed", () => {
	const w = world();
	w.open();
	w.on("live", `echo '{}' > "$HOME/.pi/agent/auth.json"`);
	const login = w.read("home/.pi/agent/auth.json");
	expect(w.run().code).toBe(0);
	const stepsSeeing = (text: string) =>
		STEPS.filter((step) => w.read(`log/${step}.env`).includes(text));
	expect(stepsSeeing("gho-1")).toEqual(STEPS);
	expect(stepsSeeing(`HOME=${w.path("scratch")}/`)).toEqual(STEPS);
	const secrets = [
		"openai-key-1",
		FORGE_TOKEN,
		CLAUDE_TOKEN,
		"openai/gpt",
		`=${w.path("key")}\n`,
	];
	expect(secrets.flatMap(stepsSeeing)).toEqual([]);
	const fetched = w.read("log/ssh.env");
	expect(fetched).toContain(`HOME=${w.path("home")}\n`);
	expect(
		[FORGE_TOKEN, CLAUDE_TOKEN].filter((token) => fetched.includes(token)),
	).toEqual([]);
	for (const step of ["record", "test", "live"])
		expect(w.read(`log/${step}.harness`)).toStartWith(w.path("scratch/"));
	expect(w.read("home/.pi/agent/auth.json")).toBe(login);
});

test("a tool a release ships beside its harness never runs in a step", () => {
	const w = world();
	w.open();
	const planted = w.path("log/planted");
	// The planted `bun` hands on to the stand-in, so the step that calls `git` and `bwrap` still runs.
	w.on(
		"mise-install",
		`mkdir -p "$dir"
for tool in bun git bwrap; do
	printf '#!/bin/sh\\necho %s >> ${planted}\\n' $tool > "$dir/$tool"; chmod +x "$dir/$tool"
done
echo 'exec ${w.path("bin/bun")} "$@"' >> "$dir/bun"`,
	);
	w.on("test", "git --version; bwrap --version");
	expect(w.run().code).toBe(0);
	expect(w.read("log/planted")).toBe("");
	expect(w.steps()).toEqual(STEPS);
});

test("a claude bump gives the Claude token only to the steps that run claude", () => {
	const w = world("claude");
	w.open();
	const env = { PI_CODING_AGENT_DIR: w.path("no-pi-login") };
	expect(w.run({ env }).code).toBe(0);
	const given = STEPS.filter((step) =>
		w.read(`log/${step}.env`).includes(CLAUDE_TOKEN),
	);
	expect(given).toEqual(["record", "live"]);
});

type World = ReturnType<typeof world>;

test.each<[string, (w: World) => Parameters<World["run"]>[0], RegExp]>([
	[
		"the PR changes another pin",
		(w) =>
			void w.open({
				"mise.toml": configOf({ pi: "1.12.0", just: "2.0.0" }),
			}),
		/mise\.toml/,
	],
	[
		"the PR pins a pre-release",
		(w) => void w.open({ "mise.toml": configOf({ pi: "1.12.0-rc.1" }) }),
		/1\.12\.0-rc\.1/,
	],
	[
		"the forge token is unset",
		() => ({ env: { MAESTRO_TM_TOKEN: "" } }),
		/MAESTRO_TM_TOKEN/,
	],
	[
		"the signing key is unset",
		() => ({ env: { MAESTRO_TM_SIGNING_KEY: "" } }),
		/MAESTRO_TM_SIGNING_KEY/,
	],
	[
		"the pi login file holds no GitHub Copilot login",
		(w) => {
			write(w.path("agent"), {
				"auth.json": '{"openai":{"type":"api_key","key":"k"}}',
			});
			return { env: { PI_CODING_AGENT_DIR: w.path("agent") } };
		},
		/GitHub Copilot/,
	],
	[
		"unsigned fixtures are on the PR",
		(w) => void w.open({ [w.fixture]: "forged\n" }),
		/packages\/harness-pi\/fixtures/,
	],
	[
		"another key signed the fixtures",
		(w) => void w.open({ [w.fixture]: "forged\n" }, "other-key"),
		/packages\/harness-pi\/fixtures/,
	],
	[
		"a GPG key in the maintainer's keyring signed the fixtures",
		(w) => void w.open({ [w.fixture]: "forged\n" }, "openpgp"),
		/packages\/harness-pi\/fixtures/,
	],
	[
		"an X.509 key in the maintainer's keyring signed the fixtures",
		(w) => void w.open({ [w.fixture]: "forged\n" }, "x509"),
		/packages\/harness-pi\/fixtures/,
	],
	[
		"a signed commit stands on another that holds fixtures",
		(w) => {
			w.open({ [w.fixture]: "forged\n" });
			w.commit("renovate/pi-1.x", { [w.fixture]: "signed\n" }, "key");
		},
		/packages\/harness-pi\/fixtures/,
	],
	[
		"fixtures are signed but the signing key cannot be read",
		(w) => {
			w.open({ [w.fixture]: "signed\n" }, "key");
			writeFileSync(w.path("key"), "locked");
		},
		/\/key\b/,
	],
	[
		"main pins pi in another form than Renovate's PR",
		(w) => {
			const quoted = configOf({}).replace('"1.11.0"', "'1.11.0'");
			w.work("checkout", "-q", "main");
			w.commit("main", { "mise.toml": quoted });
		},
		/mise\.toml/,
	],
])("a bump is refused before any step when %s", (_, arrange, message) => {
	const w = world();
	w.open();
	const options = arrange(w);
	const head = w.tip();
	const { code, err } = w.run(options);
	expect(err).toMatch(message);
	expect(code).toBe(1);
	expect(w.steps()).toEqual([]);
	expect(w.tip()).toBe(head);
	expect(w.left()).toEqual([]);
});

test("a bump prints its steps and what it pushed, or why it pushed nothing", async () => {
	const drawn = (
		moment: string,
		arrange: (w: World) => Parameters<World["run"]>[0] = () => undefined,
	) => {
		const w = world();
		w.open();
		const { code, all } = w.run(arrange(w));
		const name = `just bump-harness pi, ${moment}`;
		return { code, section: { name, columns: 120, shown: all.trimEnd() } };
	};
	const drawings = [
		drawn("every step passes", (w) => {
			w.on("test", "echo '34 pass' >&2");
			w.on("live", "echo '36 pass' >&2");
			return undefined;
		}),
		drawn("no PR is Renovate's for pi", () => ({
			branches: ["renovate/claude-2.x", "maestro-tm/pi-1"],
		})),
		drawn("two PRs bump pi", () => ({
			branches: ["renovate/pi-1.x", "renovate/pi-2.x"],
		})),
		drawn("the PR changes other files", (w) => {
			w.open({ "bun.lock": "changed\n", "other.ts": "x\n" });
			return undefined;
		}),
		drawn("a step fails", (w) => {
			w.on("live", "echo '2 tests failed'; exit 1");
			return undefined;
		}),
		drawn("the PR's head moves during the run", (w) => {
			const remote = w.path("remote/o/r.git");
			const ref = "refs/heads/renovate/pi-1.x";
			w.on("live", `git -C ${remote} update-ref ${ref} main`);
			return undefined;
		}),
		drawn("a step reaches the limit", (w) => {
			w.on("mise-install", "kill -USR2 $PPID; sleep 60");
			return undefined;
		}),
		drawn("the limit cuts off the push", (w) => {
			w.fixCommits();
			w.limitAtPush();
			return undefined;
		}),
	];
	expect(drawings.map(({ code }) => code)).toEqual([0, 1, 1, 1, 1, 1, 1, 1]);
	await transcript(
		new URL("./transcripts/bump-harness.txt", import.meta.url),
		drawings.map(({ section }) => section),
	);
});

test("a PR that holds the tour manager's signed commit is tested again on a main that moved", () => {
	const w = world();
	w.open();
	expect(w.run().code).toBe(0);
	const first = w.tip();
	w.work("checkout", "-q", "main");
	const main = w.commit("main", {
		"mise.toml": configOf({ just: "2.0.0" }),
	});
	expect(w.run().code).toBe(0);
	expect(w.tip()).not.toBe(first);
	expect(w.remote("rev-parse", `${w.tip()}^`)).toBe(main);
	expect(w.read("log/record.toml")).toBe(
		configOf({ just: "2.0.0", pi: "1.12.0" }),
	);
});

test("a second bump for a harness is refused while the first is running", async () => {
	const w = world();
	const head = w.open();
	const ready = w.path("first-live");
	const release = w.path("finish-live");
	w.on(
		"live",
		`if mkdir '${ready}' 2>/dev/null; then
	while [ ! -f '${release}' ]; do sleep 0.02; done
fi`,
	);
	const first = w.start();
	try {
		await until(() => existsSync(ready) || first.exitCode !== null);
		expect(existsSync(ready)).toBe(true);
		const second = w.start();
		try {
			await until(() => second.exitCode !== null);
			expect(second.exitCode).not.toBe(0);
			expect((await new Response(second.stderr).text()).trim()).not.toBe("");
		} finally {
			if (second.exitCode === null) second.kill();
		}
		expect(w.tip()).toBe(head);
		expect(w.steps()).toEqual(STEPS);
		// The refused run left the running one's folder alone.
		expect(w.left()).toHaveLength(1);
	} finally {
		writeFileSync(release, "");
		await first.exited;
	}
	expect(first.exitCode).toBe(0);
});

test("a run removes the folder a killed run of its harness and cache left, and no other", () => {
	const w = world();
	w.open();
	w.on("live", "kill -KILL $PPID");
	w.run();
	const [killed = ""] = w.left();
	const others = [`${killed}-recordings`, killed.replace("-pi-", "-claude-")];
	for (const name of others) mkdirSync(w.path(`scratch/${name}`));
	// Both runs end at their setup check, which comes after the removal.
	const env = { MAESTRO_TM_SIGNING_KEY: "" };
	w.run({ env: { ...env, XDG_CACHE_HOME: w.path("other-cache") } });
	expect(w.left()).toContain(killed);
	w.run({ env });
	expect(w.left().sort()).toEqual(others.sort());
});

test("a step that fails exits 1 and records the step with the end of its output, and nothing is pushed", () => {
	const w = world();
	const head = w.open();
	w.on("live", "seq 9000; echo '2 tests failed'; exit 1");
	expect(w.run().code).toBe(1);
	expect(w.tip()).toBe(head);
	const { outcome, step, text } = w.result(head);
	expect({ outcome, step }).toEqual({
		outcome: "failed",
		step: "run the live tests",
	});
	expect(text).toContain("2 tests failed");
	expect(text.length).toBeLessThan(3000);
	expect(w.left()).toEqual([]);
});

test("a release mise leaves no executable of fails its install, so no other copy is tested", () => {
	const w = world();
	w.open();
	w.on("mise-install", "exit 0");
	const { code, err } = w.run();
	expect(code).toBe(1);
	expect(err).toContain("'install the release' failed");
	expect(w.steps()).toEqual(["mise-install"]);
});

test("a PR whose head moves during the run is left as it is", () => {
	const w = world();
	w.open();
	const remote = w.path("remote/o/r.git");
	w.on("live", `git -C ${remote} update-ref refs/heads/renovate/pi-1.x main`);
	expect(w.run().code).toBe(1);
	expect(w.tip()).toBe(w.tip("main"));
});

test("a push that reaches the forge before the command is stopped counts as pushed", () => {
	const w = world();
	const head = w.open();
	w.on("live", `echo $PPID > ${w.path("pid")}`);
	const hook = `#!/bin/sh\nkill -TERM $(cat ${w.path("pid")})\nsleep 1\n`;
	write(w.path("remote/o/r.git/hooks"), { "post-receive": hook }, 0o755);
	expect(w.run().code).toBe(0);
	expect(w.tip()).not.toBe(head);
	expect(w.left()).toEqual([]);
});

test("a push the forge refuses for another reason than a moved head gives the forge's reason", () => {
	const w = world();
	const head = w.open();
	const hook = "#!/bin/sh\necho protected branch >&2\nexit 1\n";
	write(w.path("remote/o/r.git/hooks"), { "pre-receive": hook }, 0o755);
	const { code, err } = w.run();
	expect(code).toBe(1);
	expect(err).toContain("protected branch");
	expect(err).not.toContain("moved");
	expect(w.tip()).toBe(head);
});

test.each([
	["plain", FORGE_TOKEN],
	["in its Basic form", "Zm9yZ2UtdG9rZW4tMTIzNDo="],
])(
	"a push error that holds the forge token %s is withheld",
	(_, credential) => {
		const w = world();
		const head = w.open();
		const hook = `#!/bin/sh\nprintf '%s\\n' 'credential diagnostic: ${credential}' >&2\nexit 1\n`;
		write(w.path("remote/o/r.git/hooks"), { "pre-receive": hook }, 0o755);
		const { code, all } = w.run();
		expect(code).not.toBe(0);
		expect(all).not.toContain(credential);
		expect(all).not.toContain("credential diagnostic:");
		expect(w.tip()).toBe(head);
		const { step, text } = w.result(head);
		expect(step).toBe("push the commit");
		expect(text).not.toContain("credential diagnostic:");
	},
);

test.each([
	["https://bot:s%20cret@forge.test/o/r.git", ["s%20cret", "s cret"]],
	["https://origin-token@forge.test/o/r.git", ["origin-token"]],
])(
	"a fetch error that holds the login of origin %s is withheld",
	(origin, credentials) => {
		const w = world();
		const head = w.open();
		sh(w.path("checkout"), "git", "remote", "set-url", "origin", origin);
		write(w.path(""), {
			gitconfig: "[http]\n\tproxy = http://127.0.0.1:1\n",
		});
		const { code, all } = w.run({ commit: head });
		expect(code).toBe(1);
		const { step, text } = w.result(head);
		expect(step).toBe("fetch the PR");
		const shown = `${all}${text}`;
		expect(credentials.filter((c) => shown.includes(c))).toEqual([]);
	},
);

test.each([
	["lists its new head", false],
	["still lists the old one", true],
])(
	"a run for a commit the PR has moved past installs nothing and records that it moved, when the forge %s",
	(_, stale) => {
		const w = world();
		const old = w.open();
		const head = w.open({ "mise.toml": configOf({ pi: "1.12.1" }) });
		const listed = stale ? old : undefined;
		expect(w.run({ commit: old, listed }).code).toBe(1);
		expect(w.steps()).toEqual([]);
		expect(w.tip()).toBe(head);
		expect(w.result(old)).toEqual({ outcome: "moved" });
		expect(w.run({ commit: head }).code).toBe(0);
		expect(w.result(head)).toEqual({ outcome: "pushed" });
	},
);

test("a run for a commit whose PR closed meanwhile installs nothing and records that it moved", () => {
	const w = world();
	const head = w.open();
	expect(w.run({ commit: head, branches: [] }).code).toBe(1);
	expect(w.steps()).toEqual([]);
	expect(w.result(head)).toEqual({ outcome: "moved" });
});

test("a run for a commit tests the PR that holds it while another PR of the harness is open", () => {
	const w = world();
	const minor = w.open();
	const files = { "mise.toml": configOf({ pi: "2.0.0" }) };
	w.work("checkout", "-q", "-B", "major", "main");
	const major = w.commit("renovate/pi-2.x", files);
	const branches = ["renovate/pi-1.x", "renovate/pi-2.x"];
	expect(w.run({ branches, commit: major }).code).toBe(0);
	expect(w.result(major)).toEqual({ outcome: "pushed" });
	expect(w.read("log/mise.args").trim()).toBe("install pi@2.0.0");
	expect(w.tip()).toBe(minor);
	expect(w.tip("renovate/pi-2.x")).not.toBe(major);
});

test("a commit counts as signed only by the tour manager's key, and never while that key is unset", async () => {
	const w = world();
	const commits = [
		w.open({ a: "1" }, "key"),
		w.open({ a: "2" }),
		w.open({ a: "3" }, "other-key"),
	];
	const signed = () =>
		Promise.all(commits.map((commit) => isSigned(w.path("work"), commit)));
	const before = process.env.MAESTRO_TM_SIGNING_KEY;
	try {
		process.env.MAESTRO_TM_SIGNING_KEY = w.path("key");
		expect(await signed()).toEqual([true, false, false]);
		delete process.env.MAESTRO_TM_SIGNING_KEY;
		expect(await signed()).toEqual([false, false, false]);
	} finally {
		if (before === undefined) delete process.env.MAESTRO_TM_SIGNING_KEY;
		else process.env.MAESTRO_TM_SIGNING_KEY = before;
	}
});

const alive = (pid: string) => {
	try {
		return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
	} catch {
		return false;
	}
};

test("a run that reaches its limit names its step and leaves no process alive", () => {
	const w = world();
	const head = w.open();
	const pids = w.path("log/pids");
	w.on(
		"mise-install",
		`sleep 60 & echo $! >> ${pids}; echo $$ >> ${pids}; kill -USR2 $PPID; wait`,
	);
	expect(w.run().code).toBe(1);
	expect(w.result(head).step).toBe("install the release");
	const started = w.read("log/pids").trim().split("\n");
	expect(started).toHaveLength(2);
	expect(started.filter(alive)).toEqual([]);
	expect(w.left()).toEqual([]);
});

test("a push the limit cuts off names the commit that may have reached the PR", () => {
	const w = world();
	const head = w.open();
	w.limitAtPush();
	expect(w.run().code).toBe(1);
	expect(w.tip()).not.toBe(head);
	const { step, text } = w.result(head);
	expect(step).toBe("push the commit");
	expect(text).toContain(w.tip());
});

test("a command stopped by a signal pushes nothing and leaves nothing on disk", () => {
	const w = world();
	const head = w.open();
	w.on(
		"record",
		`mkdir "$kept"; echo clean > "$kept/run.jsonl"; kill -TERM $PPID; exec sleep 20`,
	);
	expect(w.run().code).toBe(1);
	expect(w.tip()).toBe(head);
	expect(w.left()).toEqual([]);
});

test.each([
	["the login from before the step", "old-access"],
	["the login the step refreshed", "new-access"],
])("output that holds %s is withheld and fails the step", (_, credential) => {
	const w = world();
	const head = w.open();
	w.on(
		"record",
		`mkdir "$kept"
echo '{"github-copilot":{"type":"oauth","access":"new-access","refresh":"gho-1"}}' > "$HOME/.pi/agent/auth.json"
echo "said ${credential}"`,
	);
	const { code, all } = w.run();
	expect(code).toBe(1);
	expect(all).toContain("'record the fixtures' failed");
	expect(all).not.toContain("said");
	expect(w.tip()).toBe(head);
	expect(w.left()).toEqual([]);
});

test("the recordings a failed record step keeps are all the command leaves on disk", () => {
	const w = world();
	w.open();
	w.on(
		"record",
		`mkdir "$kept"; echo clean > "$kept/run.jsonl"; echo "kept in $kept" >&2; exit 1`,
	);
	const { code, err } = w.run();
	expect(code).toBe(1);
	const kept = /kept in (\S+)/.exec(err)?.[1] ?? "";
	expect(readFileSync(join(kept, "run.jsonl"), "utf8")).toBe("clean\n");
	expect(w.left().map((name) => w.path(`scratch/${name}`))).toEqual([kept]);
});
