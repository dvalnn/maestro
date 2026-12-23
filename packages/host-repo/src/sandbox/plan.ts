import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { isAbsolute, posix } from "node:path";
import type { Bind, Mount, SandboxSpec } from "./types";

export const LANE_DST = "/lane";
const SYSTEM_DIRS = [
	"/usr",
	"/bin",
	"/lib",
	"/lib64",
	"/sbin",
	"/etc/ssl",
	"/etc/pki",
	"/etc/ca-certificates",
];
export const SYSTEM_FILES = [
	"/etc/resolv.conf",
	"/etc/hosts",
	"/etc/nsswitch.conf",
	"/etc/passwd",
	"/etc/group",
];

const inLane = (p: string) => p === LANE_DST || p.startsWith(`${LANE_DST}/`);

function isReadable(path: string): boolean {
	try {
		accessSync(path, constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

function resolveBind(b: Bind, what: string): { src: string; dst: string } {
	const dst = posix.resolve(b.dst ?? b.src);
	const relative = [b.src, b.dst].find(
		(p) => p !== undefined && !isAbsolute(p),
	);
	if (relative !== undefined)
		throw new Error(`${what} bind path must be absolute: ${relative}`);
	if (!existsSync(b.src))
		throw new Error(
			`${what} bind source does not exist: ${b.src}. Create it or drop the bind`,
		);
	if (dst === "/" || inLane(dst))
		throw new Error(
			`${what} bind may not land at ${dst}: ${LANE_DST} is the lane's area. Bind to another destination`,
		);
	return { src: b.src, dst };
}

/**
 * The full set of mounts for a spec, in the order they are applied. This is the whole confinement policy: the `bind`
 * entries are the only host paths a sandbox can write; writes to `tmpfs` and `overlay` entries die with it. A `copy`
 * is a host file as it was at the start, read-only like the root. A system file the host user cannot read is left out,
 * and a declared read-only bind of a copied file at its own path adds nothing.
 * @throws if a bind path is relative, missing or lands at `/` or in the lane, or a read-only or overlay source is
 * inside the lane.
 */
export function mountPlan(
	spec: SandboxSpec,
	systemFiles: string[] = SYSTEM_FILES,
): Mount[] {
	const plan: Mount[] = [
		{ kind: "proc", dst: "/proc", origin: "system" },
		{ kind: "dev", dst: "/dev", origin: "system" },
		{ kind: "tmpfs", dst: "/tmp", origin: "system" },
	];
	const addSystem = (kind: "ro-bind" | "copy", paths: string[]) => {
		for (const p of paths)
			plan.push({ kind, src: p, dst: p, origin: "system" });
	};
	addSystem("ro-bind", SYSTEM_DIRS.filter(existsSync));
	// Not a bind: a host that replaces the file leaves a bind holding a deleted one, which no nested sandbox can bind.
	// `--ro-bind-data` would not do either, as bwrap unlinks the file it mounts.
	addSystem("copy", systemFiles.filter(isReadable));
	const copied = new Set(plan.flatMap((m) => (m.kind === "copy" ? m.dst : [])));
	const laneReal = realpathSync(spec.lane);
	const outsideLane = (b: Bind, what: string) => {
		const bind = resolveBind(b, what);
		const real = realpathSync(bind.src); // follows symlinks, so a link into the lane is caught too
		if (real === laneReal || real.startsWith(`${laneReal}/`))
			throw new Error(
				`${what} bind source is inside the lane: ${b.src}. Bind a path outside the lane`,
			);
		return bind;
	};
	for (const b of spec.readOnly ?? []) {
		const bind = outsideLane(b, "read-only");
		// Binding it over its own copy would bring back the file a replacement deletes.
		if (
			copied.has(bind.dst) &&
			realpathSync(bind.src) === realpathSync(bind.dst)
		)
			continue;
		plan.push({ kind: "ro-bind", ...bind, origin: "declared" });
	}
	for (const b of spec.overlays ?? [])
		plan.push({
			kind: "overlay",
			...outsideLane(b, "overlay"),
			origin: "declared",
		});
	for (const b of spec.writable ?? [])
		plan.push({
			kind: "bind",
			...resolveBind(b, "writable"),
			origin: "adapter",
		});
	plan.push({ kind: "bind", src: spec.lane, dst: LANE_DST, origin: "lane" });
	return plan;
}

// stdin, stdout and stderr take the descriptors below.
const FIRST_COPY_FD = 3;

/**
 * bwrap arguments for a plan. Carries no environment values: argv is world-readable in /proc. The n-th `copy` of the
 * plan is read from file descriptor 3+n, which the caller opens on its source.
 */
export function bwrapArgs(plan: Mount[], argv: string[]): string[] {
	let fd = FIRST_COPY_FD;
	const a = [
		"--unshare-all",
		"--share-net",
		"--die-with-parent",
		"--new-session",
	];
	for (const m of plan) {
		if (m.kind === "ro-bind") a.push("--ro-bind", m.src, m.dst);
		else if (m.kind === "bind") a.push("--bind", m.src, m.dst);
		else if (m.kind === "copy")
			a.push("--perms", "0644", "--file", String(fd++), m.dst);
		else if (m.kind === "overlay")
			a.push("--overlay-src", m.src, "--tmp-overlay", m.dst);
		else a.push(`--${m.kind}`, m.dst);
	}
	// The root is a tmpfs bwrap builds, writable by default, and holds the copies. Only after the last bind: binds keep
	// their own flags.
	a.push("--remount-ro", "/", "--chdir", LANE_DST, "--", ...argv);
	return a;
}
