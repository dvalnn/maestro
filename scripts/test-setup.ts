import { afterAll, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// One source of the default test timeout, for `bun test` and `just test` alike.
setDefaultTimeout(120_000);

// Many tests leave their temp folders behind, so each test process gets one of its own that goes with it.
const dir = mkdtempSync(join(tmpdir(), "maestro-test-"));
process.env.TMPDIR = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));
