import { setDefaultTimeout } from "bun:test";

// One source of the default test timeout, for `bun test` and `just test` alike.
setDefaultTimeout(120_000);
