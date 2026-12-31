import { dlopen, FFIType, read } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

const LOCK_EX = 2;
const LOCK_NB = 4;
// Linux's EWOULDBLOCK, which is EAGAIN.
const EWOULDBLOCK = 11;

/**
 * Returns what frees the lock, else undefined when another process holds it. It is held until freed or the process
 * exits: no child inherits the descriptor.
 * @throws Error when `flock` fails for any other reason.
 */
export function take(path: string): (() => void) | undefined {
	const libc = dlopen("libc.so.6", {
		flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
		__errno_location: { args: [], returns: FFIType.ptr },
	});
	const fd = openSync(path, "w");
	if (libc.symbols.flock(fd, LOCK_EX | LOCK_NB) === 0)
		return () => closeSync(fd);
	const errno = read.i32(libc.symbols.__errno_location() ?? 0, 0);
	closeSync(fd);
	if (errno === EWOULDBLOCK) return undefined;
	throw new Error(`cannot lock ${path}: errno ${errno}`);
}

/** Held until the process exits. False when another process holds it. */
export const lock = (path: string) => take(path) !== undefined;
