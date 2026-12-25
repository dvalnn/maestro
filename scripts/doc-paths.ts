import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lintableFiles } from "./lintable-files";

const EXIT_FOUND = 1;
const PLACEHOLDER_OR_GLOB = /[<*?{[$…]|\.\.\./;
const NAMED_PATH =
	/`((?:\.maestro|packages|packs|scripts|docs|skills|lint|\.claude)\/[^`\s]*)/g;

const checked = (doc: string) =>
	!doc.startsWith("docs/adr/") &&
	(doc.startsWith("docs/") || !doc.includes("/"));

/** Each is `<doc>: names <path>, which does not exist`, for the root and `docs/` Markdown under `root`, except `docs/adr/`. */
export function scan(root: string): string[] {
	const files = lintableFiles(root);
	const exists = (path: string) => {
		const dir = path.endsWith("/") ? path : `${path}/`;
		return files.some((file) => file === path || file.startsWith(dir));
	};
	return lintableFiles(root, "*.md")
		.filter(checked)
		.flatMap((doc) =>
			[...readFileSync(resolve(root, doc), "utf8").matchAll(NAMED_PATH)]
				.map((match) => match[1] ?? "")
				.filter((path) => !PLACEHOLDER_OR_GLOB.test(path) && !exists(path))
				.map((path) => `${doc}: names ${path}, which does not exist`),
		);
}

if (import.meta.main) {
	const found = scan(
		resolve(process.argv[2] ?? resolve(import.meta.dir, "..")),
	);
	if (found.length) {
		console.error(
			`${found.join("\n")}\nName the path where it is now, or remove its backticks`,
		);
		process.exit(EXIT_FOUND);
	}
}
