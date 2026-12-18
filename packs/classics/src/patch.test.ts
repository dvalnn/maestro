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

test("linesOf reports mode-only, empty new and binary files with zero lines", () => {
	const dir = mkdtempSync(join(root, "no-hunks-"));
	writeFileSync(
		join(dir, "0001.patch"),
		`From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\ndiff --git a/scripts/build.sh b/scripts/build.sh\nold mode 100644\nnew mode 100755\ndiff --git a/empty b/empty\nnew file mode 100644\nindex 0000000..e69de29\ndiff --git a/image.bin b/image.bin\nindex 1234567..abcdef0 100644\nGIT binary patch\nliteral 0\nHcmV?d00001\n\n-- \n2.43.0\n`,
	);
	expect(linesOf(dir)).toEqual(
		new Map([
			["scripts/build.sh", { added: 0, removed: 0 }],
			["empty", { added: 0, removed: 0 }],
			["image.bin", { added: 0, removed: 0 }],
		]),
	);
});

test("linesOf reports both sides of a rename and credits its hunk only to the new path", () => {
	const dir = mkdtempSync(join(root, "rename-"));
	writeFileSync(
		join(dir, "0001.patch"),
		`From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\ndiff --git a/old.ts b/new.ts\nsimilarity index 50%\nrename from old.ts\nrename to new.ts\n--- a/old.ts\n+++ b/new.ts\n@@ -1 +1 @@\n-old\n+new\n-- \n2.43.0\n`,
	);
	expect(linesOf(dir)).toEqual(
		new Map([
			["old.ts", { added: 0, removed: 0 }],
			["new.ts", { added: 1, removed: 1 }],
		]),
	);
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

test("linesOf counts both trailing deletions in an unsigned patch", () => {
	const dir = mkdtempSync(join(root, "unsigned-"));
	writeFileSync(
		join(dir, "0001.patch"),
		`From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\ndiff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,3 +1 @@\n keep\n-- \n-123\n`,
	);
	expect(linesOf(dir).get("f")).toEqual({ added: 0, removed: 2 });
});
