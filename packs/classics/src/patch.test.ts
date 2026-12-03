import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linesOf } from "./patch";

const root = mkdtempSync(join(tmpdir(), "patch-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const mail = (path: string, added: number, removed: number) =>
	`From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\ndiff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,${removed} +1,${added} @@\n${"-x\n".repeat(removed)}${"+y\n".repeat(added)}-- \n2.43.0\n\n`;

test("linesOf sums the added and removed lines of a path over every commit", () => {
	const dir = mkdtempSync(join(root, "commits-"));
	writeFileSync(join(dir, "0001.patch"), mail("a.ts", 2, 1));
	writeFileSync(join(dir, "0002.patch"), mail("a.ts", 3, 4));
	expect(linesOf(dir).get("a.ts")).toEqual({ added: 5, removed: 5 });
});

test("linesOf counts the added and removed lines of a deleted file", () => {
	const dir = mkdtempSync(join(root, "deleted-"));
	const diff =
		"diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\nindex 1..0\n--- a/gone.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b";
	writeFileSync(
		join(dir, "0001.patch"),
		`From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n${diff}\n-- \n2.43.0\n\n`,
	);
	expect(linesOf(dir).get("gone.ts")).toEqual({ added: 0, removed: 2 });
});
