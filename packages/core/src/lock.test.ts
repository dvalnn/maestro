import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeLock } from "./lock";

test("a lock is refused to all others until it is freed", () => {
	const path = join(mkdtempSync(join(tmpdir(), "maestro-lock-")), "lock");
	const free = takeLock(path);
	expect(free).toBeDefined();
	expect(takeLock(path)).toBeUndefined();
	free?.();
	expect(takeLock(path)).toBeDefined();
});
