import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linesOf } from "./patch";

const mail = (path: string, added: number, removed: number) =>
	`From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\ndiff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,${removed} +1,${added} @@\n${"-x\n".repeat(removed)}${"+y\n".repeat(added)}-- \n2.43.0\n\n`;

test("linesOf sums the added and removed lines of a path over every commit", () => {
	const dir = mkdtempSync(join(tmpdir(), "patch-"));
	writeFileSync(join(dir, "0001.patch"), mail("a.ts", 2, 1));
	writeFileSync(join(dir, "0002.patch"), mail("a.ts", 3, 4));
	expect(linesOf(dir).get("a.ts")).toEqual({ added: 5, removed: 5 });
});

test("linesOf counts no line for a deleted file's added side, a pure rename or a binary file", () => {
	const dir = mkdtempSync(join(tmpdir(), "patch-"));
	const diffs = [
		"diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\nindex 1..0\n--- a/gone.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b",
		"diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts",
		"diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ",
		"diff --git a/b.ts b/b.ts\nnew file mode 100644\nindex 0..1\nGIT binary patch\nliteral 4\nLcmZQzU|<5P00001",
	];
	writeFileSync(
		join(dir, "0001.patch"),
		`From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n${diffs.join("\n")}\n-- \n2.43.0\n\n`,
	);
	const added = [...linesOf(dir)].map(([path, c]) => [path, c.added]);
	expect(added.filter(([, n]) => n !== 0)).toEqual([]);
});
