/** Aborts with `reason` after `ms` milliseconds. It never keeps the process alive. */
export function limitOf(ms: number, reason: string) {
	const limit = new AbortController();
	setTimeout(() => limit.abort(new Error(reason)), ms).unref();
	return limit.signal;
}
