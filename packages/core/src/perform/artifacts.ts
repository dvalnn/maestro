import type { Dirent } from "node:fs";
import {
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
	ARTIFACT_TYPES,
	type ArtifactRef,
	CORE_TYPES,
	findMarked,
	type NodeInstance,
	type Ports,
	replaceAt,
} from "@maestro/ir";
import type { Host, HostSetup } from "../host";
import type { Outputs } from "../node";
import { sha256Hex, walk } from "../shared";

const HASH_PREFIX = "sha256:";

/** Both absolute, since code nodes are given paths under them. */
export type ConcertDirs = { artifacts: string; scratch: string };

export const concertDirs = (root: string, concert: string): ConcertDirs => ({
	artifacts: join(root, concert, "artifacts"),
	scratch: join(root, concert, "scratch"),
});

// `unread` gets each error of a path that exists but cannot be read; what is gone holds nothing.
async function sizeOf(
	dir: string,
	unread: (error: unknown) => void,
): Promise<number> {
	const skipped = (error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") unread(error);
		return 0;
	};
	const entrySize = async (entry: Dirent) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sizeOf(path, unread);
		if (!entry.isFile()) return 0;
		return lstat(path).then((file) => file.size, skipped);
	};
	const entries = readdir(dir, { withFileTypes: true });
	return entries
		.then((found) => Promise.all(found.map(entrySize)))
		.then(total, skipped);
}

const total = (sizes: readonly number[]) =>
	sizes.reduce((sum, size) => sum + size, 0);

/** A part of a concert that could not be measured: a path in its own directory, or a host's share. */
export type Unmeasured =
	| { part: "directory"; error: unknown }
	| { part: "host"; host: string; error: unknown };

/** `bytes` leaves out what `failures` names, so it is the concert's whole size only when there are none. */
export type DiskUse = { bytes: number; failures: Unmeasured[] };

export async function diskUseOf(
	root: string,
	concert: string,
	hosts: readonly Host[],
	setup: (host: Host) => HostSetup,
): Promise<DiskUse> {
	const failures: Unmeasured[] = [];
	const usage = async (host: Host) => {
		try {
			return (await host.resources?.usage(concert, setup(host))) ?? 0;
		} catch (error) {
			failures.push({ part: "host", host: host.name, error });
			return 0;
		}
	};
	const held = await Promise.all([
		sizeOf(join(root, concert), (error) =>
			failures.push({ part: "directory", error }),
		),
		...hosts.map(usage),
	]);
	return { bytes: total(held), failures };
}

export async function makeDirs(dirs: ConcertDirs): Promise<void> {
	await mkdir(dirs.artifacts, { recursive: true });
	await mkdir(dirs.scratch, { recursive: true });
}

/** Creates an instance's scratch directory. Its name is opaque: expansion keys may be `.` or `..`. */
export const scratchDir = (dirs: ConcertDirs) =>
	mkdtemp(join(dirs.scratch, "i"));

/**
 * Every path is checked before any is moved. A reference passed on stays as it is (ADR 0007).
 * @throws Error when a path is not absolute, does not exist, lies outside `scratch`, or is not its type's kind of
 *   entry.
 */
export async function collectArtifacts(
	ports: Ports | undefined,
	outputs: Outputs,
	scratch: string,
	area: string,
	producer: NodeInstance,
): Promise<{ outputs: Outputs; artifacts: ArtifactRef[] }> {
	const moved: Record<string, unknown> = structuredClone(outputs);
	const written: { port: string; pointer: string; path: string }[] = [];
	for (const [port, schema] of Object.entries(ports ?? {}))
		for (const { type, pointer, value } of findMarked(schema, moved[port]))
			if (ARTIFACT_TYPES.has(type) && typeof value === "string") {
				const path = await ownPath(value, type, `output '${port}'`, scratch);
				written.push({ port, pointer, path });
			}
	const artifacts: ArtifactRef[] = [];
	for (const { port, pointer, path } of written) {
		const ref = await moveInto(area, path, producer);
		moved[port] = replaceAt(moved[port], pointer, ref);
		artifacts.push(ref);
	}
	return { outputs: moved, artifacts };
}

async function ownPath(
	path: string,
	type: string,
	where: string,
	scratch: string,
): Promise<string> {
	const fix = "Write it under ctx.scratch and return its absolute path";
	if (!isAbsolute(path))
		throw new Error(`${where} is '${path}', not an absolute path. ${fix}`);
	const real = await realpath(path).catch(() => undefined);
	if (real === undefined)
		throw new Error(`${where} names '${path}', which does not exist. ${fix}`);
	if (!real.startsWith(`${await realpath(scratch)}${sep}`))
		throw new Error(
			`${where} names '${path}', outside the instance's scratch directory. ${fix}`,
		);
	const dir = type === CORE_TYPES.dir;
	const stats = await lstat(real);
	if (dir ? !stats.isDirectory() : !stats.isFile())
		throw new Error(
			`${where} names '${path}', which is not a ${dir ? "directory" : "file"}, as its type '${type}' needs`,
		);
	return real;
}

async function moveInto(
	area: string,
	path: string,
	producer: NodeInstance,
): Promise<ArtifactRef> {
	const dir = await mkdtemp(join(area, "a"));
	const target = join(dir, basename(path));
	await rename(path, target);
	return {
		path: `${basename(dir)}/${basename(path)}`,
		contentHash: HASH_PREFIX + (await digest(target)),
		producer,
	};
}

/** `from` is how an error names what gave the file, such as a flag. */
export type Staged = { source: string; ref: ArtifactRef; from: string };

/** Its directory is named by the file's digest, so the same content keeps the same reference, and no directory `collectArtifacts` makes shares its name. */
export function stagedRef(name: string, bytes: Uint8Array): ArtifactRef {
	const hex = sha256Hex(bytes);
	return { path: `${hex}/${name}`, contentHash: HASH_PREFIX + hex };
}

/** @throws Error when a source is gone, or its content no longer matches its reference's hash, its copy then removed. */
export async function stage(
	area: string,
	staged: readonly Staged[],
): Promise<void> {
	for (const { source, ref, from } of staged) {
		const target = join(area, ref.path);
		await mkdir(dirname(target), { recursive: true });
		const copied = await copyFile(source, target).then(
			() => true,
			() => false,
		);
		const bytes = copied ? await readFile(target) : undefined;
		if (
			bytes &&
			stagedRef(basename(target), bytes).contentHash === ref.contentHash
		)
			continue;
		await rm(target, { force: true });
		throw new Error(
			`${from} names '${source}', which ${copied ? "changed" : "is gone"} since the concert was composed. Perform it again`,
		);
	}
}

// The SHA-256 of a file's bytes, or of a directory's sorted entry list: each entry's relative path, its kind, and
// its file digest or link target, each field NUL-terminated.
async function digest(path: string): Promise<string> {
	if (!(await lstat(path)).isDirectory()) return fileDigest(path);
	const entries = await walk(path);
	const lines = await Promise.all(entries.map((e) => entryLine(path, e)));
	return new Bun.CryptoHasher("sha256")
		.update(lines.sort().join(""))
		.digest("hex");
}

async function fileDigest(path: string): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
	return hasher.digest("hex");
}

async function entryLine(root: string, entry: Dirent): Promise<string> {
	const path = join(entry.parentPath, entry.name);
	const name = relative(root, path);
	if (entry.isFile()) return `${name}\0file\0${await fileDigest(path)}\0`;
	if (entry.isDirectory()) return `${name}\0dir\0\0`;
	if (entry.isSymbolicLink()) return `${name}\0link\0${await readlink(path)}\0`;
	throw new Error(`'${path}' is not a file, directory or symbolic link`);
}
