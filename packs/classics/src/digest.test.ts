import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import {
	array,
	configure,
	field,
	maestro,
	root,
	stagedOutputs,
	stubPreset,
	textField,
	useWorkspace,
} from "../acceptance/cli";
import { git } from "../acceptance/setup";

useWorkspace();
beforeAll(stubPreset);

const readAt = "2027-01-03T08:17:00+05:30";
const changedAt = "2027-01-02T18:43:00+05:30";
const paperLog = { label: "Keeper's paper log" };
const source = { ...paperLog, url: "https://example.org/observatory/log" };
const decision = {
	id: "private-key-archives",
	at: changedAt,
	about: [],
	sources: [source],
	kind: "decided",
	title: "Catalogues stay on site",
};
const question = {
	id: "private-key-lantern",
	at: changedAt,
	about: [],
	sources: [source],
	kind: "waits",
	title: "Where should the lantern go?",
	text: "Which shelf gets the lantern until spring?",
	options: [
		{
			label: "High shelf",
			text: "Use the shelf by the window",
			effect: "The sill stays clear",
		},
		{ label: "Low shelf", text: "Use the shelf by the door" },
	],
	recommend: { label: "High shelf", why: "Children cannot reach it there" },
};

// `reply` is what the stub agent hands in; text that is not JSON fails it.
async function performDay(
	items: readonly unknown[],
	over = {},
	reply?: object | string,
	flags = ["--preset", "stub"],
) {
	const path = join(root, "day.json");
	await Bun.write(
		path,
		JSON.stringify({
			project: "Pocket Observatory",
			date: "2027-01-02",
			asOf: readAt,
			foot: "The keeper checks the log at dawn.",
			items,
			...over,
		}),
	);
	const ran = await maestro(
		["perform", "classics.digest", "--day", path, ...flags, "--json"],
		reply === undefined
			? {}
			: {
					MAESTRO_STUB_OUTPUTS: stagedOutputs({ "agent/words.json": reply }),
				},
	);
	expect(ran.out, ran.err).not.toBe("");
	const result: unknown = JSON.parse(ran.out);
	return result;
}

async function pageOf(
	items: unknown[],
	over = {},
	reply?: object | string,
	flags?: string[],
) {
	const result = await performDay(items, over, reply, flags);
	expect(result).toMatchObject({ status: "ok" });
	expect(field(field(result, "outputs"), "page")).toHaveLength(1);
	const shown = await maestro([
		"artifact",
		"show",
		textField(result, "id"),
		"page",
		"--path",
	]);
	expect(shown.code, shown.err).toBe(0);
	return Bun.file(shown.out.trim()).text();
}

async function agentsRun(result: unknown) {
	const listed = await maestro(["ls", textField(result, "id"), "--json"]);
	const instances = array(field(JSON.parse(listed.out), "instances"));
	return instances.filter(
		(i) =>
			field(i, "kind") === "repo.agent" && field(i, "status") !== "skipped",
	);
}

function documentText(html: string, scope: string) {
	const chunks: string[] = [];
	const content = new HTMLRewriter()
		.on("script, style, template", {
			element(element) {
				element.remove();
			},
		})
		.transform(html);
	new HTMLRewriter()
		.on(scope, {
			text(chunk) {
				chunks.push(chunk.text);
			},
		})
		.transform(content);
	return decoded(chunks.join(""));
}

const decoded = (text: string) =>
	text
		.replaceAll(/(?:&apos;|&#0*39;|&#x0*27;)/gi, "'")
		.replaceAll(/(?:&rsquo;|&#0*8217;|&#x0*2019;)/gi, "’")
		.replaceAll(/(?:&lt;|&#0*60;|&#x0*3c;)/gi, "<")
		.replaceAll(/(?:&gt;|&#0*62;|&#x0*3e;)/gi, ">");

// What `copy.js` asks of an element of the page, whose tree the test parses from the file.
class PageElement {
	children: PageElement[] = [];
	dataset: Record<string, string> = {};
	style = {};
	textContent = "";
	value = "";
	onclick?: () => unknown;
	oninput?: () => void;
	classList = { toggle() {} };
	constructor(
		readonly tag: string,
		readonly attributes: Record<string, string>,
	) {
		this.value = attributes.value ?? "";
		for (const [name, value] of Object.entries(attributes))
			if (name.startsWith("data-")) this.dataset[name.slice(5)] = value;
	}
	get id() {
		return this.attributes.id;
	}
	get firstChild() {
		return this.children[0];
	}
	setAttribute() {}
	removeAttribute() {}
	listeners: Record<string, (event: object) => void> = {};
	addEventListener(type: string, listener: (event: object) => void) {
		this.listeners[type] = listener;
	}
	all(): PageElement[] {
		return this.children.flatMap((c) => [c, ...c.all()]);
	}
	/** Takes a tag, a class, or two of them as ancestor and descendant. */
	querySelectorAll(selector: string): PageElement[] {
		return selector
			.split(" ")
			.reduce<PageElement[]>(
				(from, part) =>
					from.flatMap((e) =>
						e
							.all()
							.filter((c) =>
								part.startsWith(".")
									? c.attributes.class?.split(" ").includes(part.slice(1))
									: c.tag === part,
							),
					),
				[this],
			);
	}
	querySelector(selector: string) {
		return this.querySelectorAll(selector)[0];
	}
}

function treeOf(html: string) {
	const root = new PageElement("#document", {});
	const open = [root];
	new HTMLRewriter()
		.on("*", {
			element(element) {
				const attributes = Object.fromEntries(
					[...element.attributes].map(([name, value]) => [
						name,
						decoded(value),
					]),
				);
				const made = new PageElement(element.tagName, attributes);
				open.at(-1)?.children.push(made);
				if (["meta", "br"].includes(element.tagName) || element.selfClosing)
					return;
				open.push(made);
				element.onEndTag(() => {
					open.pop();
				});
			},
			text(chunk) {
				for (const element of open) element.textContent += decoded(chunk.text);
			},
		})
		.transform(html);
	return root;
}

// The page with its own last script run, and the text its copy button puts on the clipboard.
function openPage(html: string) {
	const tree = treeOf(html);
	const byId = (id: string) => tree.all().find((e) => e.id === id) ?? null;
	const document = {
		documentElement: tree.firstChild,
		getElementById: byId,
		querySelector: (s: string) => tree.querySelector(s),
		querySelectorAll: (s: string) => tree.querySelectorAll(s),
	};
	let copied = "";
	const navigator = {
		clipboard: {
			async writeText(text: string) {
				copied = text;
			},
		},
	};
	const script = html.slice(
		html.lastIndexOf("<script>") + "<script>".length,
		html.lastIndexOf("</script>"),
	);
	new Function(
		"document",
		"navigator",
		"matchMedia",
		"setTimeout",
		"performance",
		script,
	)(
		document,
		navigator,
		() => ({ matches: true }),
		() => 0,
		{ now: () => 1000 },
	);
	return {
		pick(tag: string, label: string) {
			const options = byId(tag)?.querySelectorAll(".opt");
			options?.find((o) => o.value === label)?.onclick?.();
		},
		write(tag: string, words: string) {
			const field = byId(tag)?.querySelector("textarea");
			if (!field) throw new Error(`no field on ${tag}`);
			field.value = words;
			field.oninput?.();
		},
		press(key: string) {
			byId("waits")?.listeners.keydown?.({
				key,
				target: {},
				preventDefault() {},
			});
		},
		async copy() {
			await byId("copy")?.onclick?.();
			return copied;
		},
	};
}

const rowsOf = (html: string) => {
	let rows = 0;
	const marked = new HTMLRewriter()
		.on("li", {
			element(element) {
				element.setAttribute("data-test-row", String(rows++));
			},
		})
		.transform(html);
	return Array.from({ length: rows }, (_, i) =>
		documentText(marked, `[data-test-row="${i}"]`),
	);
};

function regionsOf(html: string) {
	let regions = 0;
	const marked = new HTMLRewriter()
		.on("main, section, article, div, [role=region]", {
			element(element) {
				element.setAttribute("data-test-region", String(regions++));
			},
		})
		.transform(html);
	return Array.from({ length: regions }, (_, i) =>
		documentText(marked, `[data-test-region="${i}"]`),
	);
}

test("draws the observatory's facts and sources without a forge or tickets", async () => {
	const url = "https://example.org/observatory/catalogue";
	const html = await pageOf([
		{ ...decision, sources: [paperLog, { label: "Scanned catalogue", url }] },
		{ ...question, sources: [{ label: "Lantern log", url }] },
		{
			...decision,
			id: "private-key-literal",
			title: "Keep the <em>proof</em> label",
			at: "2027-01-02T20:05Z",
			sources: [{ label: "Label proof", url }],
		},
		{
			...decision,
			id: "private-key-unused",
			kind: "note",
			title: "Uncited maintenance memo",
		},
	]);
	const text = documentText(html, "body");
	for (const fact of [
		"Pocket Observatory",
		"3 January, 08:17",
		"The keeper checks the log at dawn.",
		"Which shelf gets the lantern until spring?",
		"Use the shelf by the window",
		"The sill stays clear",
		"Use the shelf by the door",
		"Children cannot reach it there",
		"Keeper's paper log",
		"Scanned catalogue",
		"Keep the <em>proof</em> label",
		"20:05",
	]) {
		expect(text).toContain(fact);
	}
	expect(text).not.toContain("2027-01-02T20:05Z");
	expect(text).not.toContain(readAt);
	expect(documentText(html, "a")).not.toContain("Keeper's paper log");
	expect(documentText(html, `a[href="${url}"]`)).toContain("Scanned catalogue");
	const why = question.recommend.why;
	expect(documentText(html, '[value="High shelf"]')).toContain(why);
	expect(documentText(html, '[value="Low shelf"]')).not.toContain(why);
	expect(text).not.toContain("private-key-");
	expect(text).not.toContain("0 landed");
	expect(text).not.toContain("Uncited maintenance memo");
});

test("shows backticked question text as literal code, and copies it as written", async () => {
	const html = await pageOf([
		decision,
		{ ...question, text: "Should the label read `<em>proof</em>`?" },
	]);
	expect(documentText(html, "code")).toContain("<em>proof</em>");
	expect(documentText(html, "body")).not.toContain("`<em>proof</em>`");
	const page = openPage(html);
	page.write("A1", "Yes");
	expect(await page.copy()).toContain("`<em>proof</em>`");
});

test("answers with the first letter an option shows, where its label opens with code", async () => {
	const options = [{ label: "`ls` first", text: "List before the move" }];
	const page = openPage(
		await pageOf([decision, { ...question, options, recommend: undefined }]),
	);
	page.press("l");
	expect(await page.copy()).toContain("Answer: `ls` first");
});

test("keeps changes joined by a chain of tickets in the first named topic", async () => {
	const change = {
		at: changedAt,
		sources: [
			{ label: "Night shift notebook", url: "https://example.org/night" },
		],
	};
	const html = await pageOf([
		{
			...change,
			id: "lens",
			kind: "shipped",
			title: "Cleaned the lens",
			about: ["OBS-1"],
		},
		{
			...change,
			id: "hinges",
			kind: "moved",
			title: "Adjusted the hinges",
			about: ["OBS-2"],
			group: "Dome repairs",
			state: "Waiting for a dry night",
		},
		{
			...change,
			id: "door",
			kind: "shipped",
			title: "Hung the door",
			about: ["OBS-1", "OBS-2"],
			group: "Carpentry",
			at: "2027-01-01T00:12:49+05:30",
			sources: [{ label: "Ticket OBS-1", url: "https://example.org/OBS-1" }],
			was: "Loose fabric",
			now: "Oak shutter",
		},
		{
			...change,
			id: "catalogue",
			kind: "shipped",
			title: "Filed the catalogue",
			about: ["OBS-3"],
			group: "Records",
		},
		{
			...change,
			id: "maps",
			kind: "shipped",
			title: "Dried the maps",
			about: [],
		},
		{
			...change,
			id: "stove",
			kind: "shipped",
			title: "Swept the stove",
			about: [],
			group: "Hearth",
		},
		{
			...change,
			id: "plaster",
			kind: "moved",
			title: "Mixed the plaster",
			about: [],
			group: "Walls",
			state: "Still wet",
		},
		{
			...change,
			id: "slates",
			kind: "shipped",
			title: "Laid the slates",
			about: ["OBS-4"],
			group: "Roof",
		},
		{
			...change,
			id: "gutter",
			kind: "moved",
			title: "Cleared the gutter",
			about: ["OBS-5"],
			group: "Drains",
			state: "Half done",
		},
		{
			...change,
			id: "nails",
			kind: "shipped",
			title: "Bought the nails",
			about: ["OBS-4"],
		},
		{
			...change,
			id: "ladder",
			kind: "shipped",
			title: "Fixed the ladder",
			about: ["OBS-4", "OBS-5"],
		},
	]);
	const numbersOf = (topic: string) =>
		rowsOf(html)
			.filter((row) => row.includes(topic))
			.flatMap((row) => row.match(/\d+/g) ?? []);
	expect(numbersOf("Dome repairs")).toEqual(["2", "1"]);
	// The last number is of the changes that the row leaves out.
	expect(numbersOf("Roof")).toEqual(["3", "1", "1"]);
	expect(numbersOf("Hearth")).toEqual(["1"]);
	expect(numbersOf("Walls")).toEqual(["1"]);
	const regions = regionsOf(html);
	const repairs = regions.find(
		(text) =>
			[
				"Dome repairs",
				"Cleaned the lens",
				"Adjusted the hinges",
				"Hung the door",
			].every((fact) => text.includes(fact)) &&
			!["Filed the catalogue", "Dried the maps"].some((fact) =>
				text.includes(fact),
			),
	);
	expect(repairs).toBeDefined();
	for (const fact of [
		"Night shift notebook",
		"18:43",
		"1 January, 00:12",
		"Ticket OBS-1",
		"Waiting for a dry night",
		"Loose fabric",
		"Oak shutter",
	]) {
		expect(repairs).toContain(fact);
	}
	expect(repairs).not.toContain("2 January, 18:43");
	expect(repairs).not.toContain("18:43:00");
	expect(repairs).not.toContain("00:12:49");
	expect(repairs?.match(/OBS-\d+/g)).toEqual(["OBS-1"]);
	expect(
		regions.some(
			(text) =>
				text.includes("Records") &&
				text.includes("Filed the catalogue") &&
				!text.includes("Hung the door") &&
				!text.includes("Dried the maps"),
		),
	).toBe(true);
	expect(
		regions.some(
			(text) =>
				text.includes("Other") &&
				text.includes("Dried the maps") &&
				!text.includes("Hung the door") &&
				!text.includes("Filed the catalogue"),
		),
	).toBe(true);
});

const mention = "@keeper";
const ticketed = { ...question, about: ["OBS-7", "OBS-8"], name: "Q2" };
const unticketed = {
	...question,
	id: "private-key-rope",
	title: "Who mends the rope?",
	sources: [paperLog, { label: "Rope file", url: "https://example.org/rope" }],
};
const pending = {
	id: "private-key-oil",
	kind: "pending",
	title: "Lamp oil awaits a merge",
	body: "The keeper merges it.",
	at: "2027-01-02T05:41:00+05:30",
	about: ["OBS-9"],
	sources: [{ label: "OBS-9", url: "https://example.org/observatory/9" }],
};

test("copies each answer under its ticket or its sources, and the rest as open", async () => {
	const html = await pageOf(
		[decision, ticketed, unticketed, { ...ticketed, id: "private-key-last" }],
		{ mention },
	);
	expect(documentText(html, 'a[href="https://example.org/rope"]')).toContain(
		"Rope file",
	);
	const page = openPage(html);
	page.pick("A1", "High shelf");
	page.write("A2", "The night shift");
	const text = await page.copy();
	expect(text).not.toContain(mention);
	expect(text).toContain("Pocket Observatory for Saturday 2 January 2027");
	expect(text).toContain("3 January, 08:17");
	expect(text).not.toContain(readAt);
	const [, first, second, open] = text.split("\n\n");
	expect(first).toStartWith("A1 (ticket OBS-7)\n");
	expect(first).toContain(question.text);
	expect(first).toContain("\nQ2: High shelf");
	expect(second).toStartWith(
		"A2 (no ticket; from Keeper's paper log; Rope file, https://example.org/rope)\n",
	);
	expect(second).toEndWith("\nAnswer: The night shift");
	expect(open?.trim()).toEndWith(": A3");
});

test("opens the copied text with the mention when all answers are for one ticket", async () => {
	const page = openPage(
		await pageOf([decision, ticketed, unticketed], { mention }),
	);
	page.write("A1", "The sill");
	expect(await page.copy()).toStartWith(`${mention} `);
});

test("a quiet ticket follows the questions with a source link and no answer field", async () => {
	const questionsOnly = await pageOf([question]);
	const html = await pageOf([pending, question]);
	const text = documentText(html, "body");
	expect(text).toContain(question.text);
	for (const fact of [pending.title, pending.body, "05:41"])
		expect(text).toContain(fact);
	const untimed = await pageOf([{ ...pending, at: null }]);
	expect(documentText(untimed, "body")).not.toContain("gives no time");
	expect(text.indexOf(pending.title)).toBeGreaterThan(
		text.indexOf(question.text),
	);
	const link = documentText(
		html,
		'a[href="https://example.org/observatory/9"]',
	);
	expect(link.trim()).not.toBe("");
	expect(treeOf(html).querySelectorAll("textarea")).toHaveLength(
		treeOf(questionsOnly).querySelectorAll("textarea").length,
	);
});

test("refuses a day file with replied and names the field", async () => {
	const result = await performDay([{ ...question, replied: null }]);
	expect(result).toMatchObject({ status: "rejected" });
	expect(textField(result, "reason")).toMatch(/\breplied\b/);
});

test("publishes the open question and its recommendation even when nothing else moved", async () => {
	const html = await pageOf([question]);
	const text = documentText(html, "body");
	expect(text).toContain("Which shelf gets the lantern until spring?");
	expect(text).toContain("High shelf");
	expect(text).toContain("Children cannot reach it there");
});

test.each([
	{ count: 6, across: 6, rows: 1, tall: false },
	{ count: 7, across: 6, rows: 2, tall: true },
])(
	"seats $count open questions $across to a row over $rows",
	async ({ count, across, rows, tall }) => {
		const asked = Array.from({ length: count }, (_, i) => ({
			...question,
			id: `ask-${i}`,
		}));
		const tree = treeOf(await pageOf(asked));
		const [line] = tree.querySelectorAll(".line");
		const [end] = tree.querySelectorAll(".end");
		expect(line?.attributes.style).toBe(`--across:${across}`);
		expect(end?.attributes.style).toBe(
			`grid-area:1/${across + 1}/span ${rows}`,
		);
		expect(tree.querySelectorAll(".long")).toHaveLength(tall ? 1 : 0);
		expect(tree.querySelectorAll(".many")).toHaveLength(tall ? 1 : 0);
	},
);

test.each([
	{
		case: "an item omits about",
		items: [{ ...decision, about: undefined }],
		identifiers: [
			decision.id,
			decision.title,
			"items[0]",
			"items.0",
			"/items/0",
		],
		faults: ["about"],
	},
	{
		case: "two kinds share an id",
		items: [decision, { ...question, id: decision.id }],
		identifiers: [decision.id],
		faults: [],
	},
	{
		case: "a recommendation names no option",
		items: [
			decision,
			{
				...question,
				recommend: { label: "Roof", why: "It is out of the way" },
			},
		],
		identifiers: [
			question.id,
			question.title,
			question.text,
			"items[1]",
			"items.1",
			"/items/1",
		],
		faults: [],
	},
	{
		case: "its date is past the month's end",
		items: [decision],
		over: { date: "2027-02-30" },
		identifiers: ["2027-02-30"],
		faults: ["date"],
	},
	{
		case: "its date is in no month",
		items: [decision],
		over: { date: "2027-13-01" },
		identifiers: ["2027-13-01"],
		faults: ["date"],
	},
	{
		case: "its times name a day past the month's end",
		items: [{ ...decision, at: "2027-02-30T18:43:00+05:30" }],
		over: { asOf: "2027-02-31T08:17:00+05:30" },
		identifiers: [decision.id],
		faults: ["2027-02-30", "asOf", "2027-02-31"],
	},
	{
		case: "a time is on no clock or at no offset",
		items: [
			"2027-01-02T24:43:00+05:30",
			"2027-01-02T18:60:00+05:30",
			"2027-01-02T18:43:61+05:30",
			"2027-01-02T18:43:00+24:30",
			"2027-01-02T18:43:00+05:60",
		].map((at, i) => ({ ...decision, id: `clock-${i}`, at })),
		identifiers: ["ISO 8601"],
		faults: ["items.0", "items.1", "items.2", "items.3", "items.4"],
	},
	{
		case: "an item has no source",
		items: [{ ...decision, sources: [] }],
		identifiers: ["items.0"],
		faults: ["sources"],
	},
	{
		case: "no source of an item has a link",
		items: [{ ...decision, sources: [paperLog] }],
		identifiers: ["items.0"],
		faults: ["url"],
	},
	{
		case: "a source's URL would run a script",
		items: [
			{ ...decision, sources: [{ ...source, url: "javascript:alert(1)" }] },
		],
		identifiers: ["items.0"],
		faults: ["url", "http"],
	},
])("rejects a day when $case", async (example) => {
	const result = await performDay(example.items, example.over);
	expect(result).toMatchObject({ status: "rejected" });
	const reason = textField(result, "reason");
	expect(
		example.identifiers.some((identifier) => reason.includes(identifier)),
		reason,
	).toBe(true);
	expect(
		example.faults.filter((fault) => !reason.includes(fault)),
		reason,
	).toEqual([]);
});

const shipped = {
	id: "private-key-door",
	at: changedAt,
	about: [],
	sources: [source],
	kind: "shipped",
	title: "Hung the door",
};

test("settles ok with the facts alone, and says so, when the one agent fails", async () => {
	const result = await performDay([shipped], {}, "no reply");
	expect(result).toMatchObject({ status: "ok" });
	expect(await agentsRun(result)).toHaveLength(1);
	const failed = await pageOf([shipped], {}, "no reply");
	const facts = documentText(failed, "body");
	expect(facts).toContain(shipped.title);
	expect(documentText(failed, `a[href="${source.url}"]`)).toContain(
		source.label,
	);
	const worded = await pageOf([shipped], {}, { topics: [] });
	expect(facts).not.toBe(documentText(worded, "body"));
});

test("with --no-words draws the facts alone, with no agent, runtime or profile", async () => {
	const items = [
		shipped,
		{ ...decision, body: "Paper copies stay in the dome." },
	];
	const unworded = await pageOf(items, {}, { topics: [] });
	await configure({ profiles: {}, target: undefined });
	const page = await pageOf(items, {}, undefined, ["--no-words"]);
	const facts = documentText(page, "body");
	expect(facts).toContain(decision.title);
	expect(facts).toContain("Paper copies stay in the dome.");
	expect(page).toBe(unworded);
});

test("the README's git log example prints a day file that --no-words draws", async () => {
	const readme = await Bun.file(join(import.meta.dir, "../README.md")).text();
	const [, example = ""] =
		/#### A day file from `git log`.*?```ts\n(.*?)```/s.exec(readme) ?? [];
	const repo = mkdtempSync(join(root, "git-day-"));
	const script = join(repo, "git-day.ts");
	await Bun.write(script, example);
	git(repo, "init", "-q");
	const commit = (at: string, ...message: string[]) => {
		const words = message.flatMap((m) => ["-m", m]);
		const made = Bun.spawnSync(
			["git", "commit", "-q", "--allow-empty", ...words],
			{
				cwd: repo,
				env: {
					PATH: process.env.PATH,
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_AUTHOR_NAME: "keeper",
					GIT_AUTHOR_EMAIL: "keeper@localhost",
					GIT_COMMITTER_NAME: "keeper",
					GIT_COMMITTER_EMAIL: "keeper@localhost",
					GIT_COMMITTER_DATE: at,
				},
			},
		);
		expect(made.exitCode, made.stderr.toString()).toBe(0);
	};
	// The first is on 2 January in the zone below, and the second on 3 January.
	commit("2027-01-01T20:00:00Z", "Hung the door", "It is oak.");
	commit("2027-01-02T20:00:00Z", "Swept the stove");
	const ran = Bun.spawnSync([process.execPath, script, "2027-01-02"], {
		cwd: repo,
		env: { PATH: process.env.PATH, TZ: "Asia/Kolkata" },
	});
	expect(ran.exitCode, ran.stderr.toString()).toBe(0);
	const day: unknown = JSON.parse(ran.stdout.toString());
	const items = array(field(day, "items"));
	const html = await pageOf(items, day ?? {}, undefined, ["--no-words"]);
	const text = documentText(html, "body");
	const hash = git(repo, "log", "-1", "--skip=1", "--format=%h").trim();
	for (const fact of ["Hung the door", "It is oak.", "01:30", hash])
		expect(text).toContain(fact);
	expect(text).not.toContain("Swept the stove");
});

test("one agent reads a day of decisions alone", async () => {
	expect(await agentsRun(await performDay([decision]))).toHaveLength(1);
});

test.each([
	{
		case: "an idle day",
		items: [],
		settled: { status: "ok", outputs: { page: [] } },
	},
	{
		case: "a day of notes alone",
		items: [{ ...decision, kind: "note" }],
		settled: { status: "ok", outputs: { page: [] } },
	},
	{
		case: "a day of questions alone, which has a page",
		items: [question],
		settled: { status: "ok", outputs: { page: [expect.anything()] } },
	},
	{
		case: "a refused file",
		items: [shipped, { ...decision, id: shipped.id }],
		settled: { status: "rejected" },
	},
])("starts no agent for $case", async ({ items, settled }) => {
	const result = await performDay(items);
	expect(result).toMatchObject(settled);
	expect(await agentsRun(result)).toEqual([]);
});

const change = (id: string, over: object = {}) => ({
	...shipped,
	id,
	title: `Source words for ${id}`,
	...over,
});

const sectionOf = (html: string, fact: string) => {
	const found = [...html.matchAll(/<main class="page topic".*?<\/main>/gs)]
		.map(([main]) => documentText(main, "main"))
		.filter((text) => text.includes(fact));
	expect(found, fact).toHaveLength(1);
	return found[0];
};

const said = (name: string, has: unknown[]) => ({
	name,
	title: `${name} headline`,
	text: `${name} told plainly`,
	has,
});

test("draws the agent's topics, each change in the first that names it or its ticket", async () => {
	const html = await pageOf(
		[
			change("first", { about: ["OBS-1"] }),
			change("mate", { about: ["OBS-1", "OBS-2"] }),
			change("far", { about: ["OBS-2"] }),
			change("twice"),
			change("unnamed", { group: "Records" }),
			change("joined"),
			change("along"),
			change("tied", { about: ["OBS-2"] }),
		],
		{},
		{
			topics: [
				said("Dome", ["private-key-none", "far", "twice"]),
				said("Roof", ["first", "twice", "joined", { of: ["along", "tied"] }]),
				said("Hollow", ["twice", "private-key-ghost"]),
				said("Records", ["joined"]),
			],
		},
	);
	const dome = sectionOf(html, "Dome headline");
	for (const fact of [
		"Dome told plainly",
		"Source words for first",
		"Source words for mate",
		"Source words for far",
		"Source words for twice",
	])
		expect(dome).toContain(fact);
	expect(sectionOf(html, "Source words for twice")).toBe(dome);
	expect(sectionOf(html, "Source words for first")).toBe(dome);
	// A line is one row, so what it covers follows the ticket of any of it.
	expect(sectionOf(html, "Source words for along")).toBe(dome);
	expect(sectionOf(html, "Source words for joined")).toContain("Roof headline");
	expect(sectionOf(html, "Source words for unnamed")).not.toContain("headline");
	// No row for a line that only repeats a change.
	expect(treeOf(html).querySelectorAll(".topic li")).toHaveLength(7);
	const text = documentText(html, "body");
	expect(text).not.toContain("Hollow");
	expect(text).not.toContain("Records headline");
});

test("shows one line over several items with all their sources and tags, marked as claimed", async () => {
	const cites = (label: string) => ({
		sources: [
			{ label, url: `https://example.org/log/${encodeURIComponent(label)}` },
			{ label: "Shift book", url: "https://example.org/shift" },
		],
	});
	const items = [
		change("hinge", { ...cites("Hinge log"), was: "Stuck", now: "Free" }),
		change("latch", {
			...cites("Latch log"),
			kind: "moved",
			state: "Waiting for glue",
		}),
		{
			...decision,
			id: "oil",
			title: "Source oil",
			undo: "Pour it back",
			...cites("Oil slip"),
		},
		{
			...decision,
			id: "wick",
			title: "Source wick",
			undo: "Trim it again",
			...cites("Wick slip"),
		},
		{ ...decision, id: "wax", title: "Source wax" },
		change("memo", { ...cites("Memo pad"), kind: "note" }),
		question,
	];
	const html = await pageOf(
		items,
		{},
		{
			topics: [
				said("Door", [
					{
						of: ["hinge", "latch", "memo"],
						title: "The door <b>shuts</b> https://evil.example",
						text: "Both parts were seen to.",
						was: "It jammed",
						now: "It closes",
						pairs: [["Paint", "Green"]],
						table: [["Part"], ["Brass pin"]],
					},
				]),
			],
			decided: [
				{ of: "wax", title: "Wax stays" },
				{
					of: ["wick", "oil"],
					title: "Lamps burn oil",
					was: "Tallow",
					pairs: [["Fuel", "Paraffin"]],
					table: [["Lamp"], ["Porch"]],
				},
				{ of: ["oil", "private-key-lantern"], title: "Never shown" },
				{ of: "oil", title: "Said twice" },
			],
		},
	);
	const door = sectionOf(html, "Door headline");
	for (const fact of [
		"The door <b>shuts</b> https://evil.example",
		"Both parts were seen to.",
		"Claimed",
		"Hinge log",
		"Latch log",
		"Memo pad",
		"Waiting for glue",
		"It jammed",
		"It closes",
		"Green",
		"Brass pin",
		"1 landed, 1 not landed yet",
	])
		expect(door).toContain(fact);
	expect(door).not.toContain("Stuck");
	expect(door).not.toContain("Free");
	// Two items of one line share a source and a time.
	expect(door?.match(/Shift book|18:43/g)?.sort()).toEqual([
		"18:43",
		"Shift book",
	]);
	expect(documentText(html, ".topic .mark .hid")).toBe("landednot landed yet");
	expect(html).not.toContain('href="https://evil.example');
	const rows = rowsOf(html).filter((row) => /^D\d/.test(row));
	expect(rows.map((row) => row.match(/D\d/g))).toEqual([["D1", "D2"], ["D3"]]);
	for (const fact of [
		"Lamps burn oil",
		"Oil slip",
		"Wick slip",
		"Pour it back",
		"Trim it again",
		"Tallow",
		"Paraffin",
		"Porch",
	])
		expect(rows[0]).toContain(fact);
	const text = documentText(html, "body");
	expect(text).toContain(question.text);
	expect(text).toContain("1 line of the agent’s left out");
	expect(text).not.toContain("Never shown");
	expect(text).not.toContain("Said twice");
});

test("small decisions share a counted control and keep their tags, words and links", async () => {
	const oil = {
		...decision,
		id: "oil",
		title: "Keep the oil log on paper",
		sources: [{ label: "Oil log", url: "https://example.org/oil" }],
	};
	const wax = {
		...decision,
		id: "wax",
		title: "Keep the wax log on paper",
		sources: [{ label: "Wax log", url: "https://example.org/wax" }],
	};
	const html = await pageOf(
		[oil, wax, { ...decision, id: "ink" }],
		{},
		{
			topics: [],
			decided: [
				{ of: "oil", small: true },
				{ of: "wax", small: true, title: "Wax stays on paper" },
			],
		},
	);
	const tree = treeOf(html);
	const controls = tree
		.all()
		.filter(
			(element) =>
				["summary", "button", "label", "a"].includes(element.tag) ||
				element.attributes.role === "button",
		);
	const counted = controls.filter((element) =>
		/\b(?:2|two)\b/i.test(
			element.attributes["aria-label"] ?? element.textContent,
		),
	);
	expect(counted).toHaveLength(1);
	const text = documentText(html, "details");
	for (const fact of ["D1", "D2", oil.title, "Wax stays on paper"])
		expect(text).toContain(fact);
	expect(text).not.toContain(decision.title);
	const page = documentText(html, "body");
	expect(page.split("Wax stays on paper")).toHaveLength(2);
	expect(page).toContain("Claimed: an agent");
	const missingLinks = [...oil.sources, ...wax.sources].filter(
		({ url }) => !documentText(html, `a[href="${url}"]`).trim(),
	);
	expect(missingLinks).toEqual([]);
});

test("a small decision in its source's words claims no words of the agent", async () => {
	const html = await pageOf(
		[shipped, decision, { ...decision, id: "ink" }],
		{},
		{
			topics: [],
			decided: [{ of: [decision.id, "ink"], small: true }],
		},
	);
	expect(documentText(html, "summary")).toContain("2");
	expect(documentText(html, "details")).toContain(decision.title);
	expect(documentText(html, "body")).not.toContain("Claimed: an agent");
});

test("keeps an agent table even when there are no other change details", async () => {
	const html = await pageOf(
		[shipped],
		{},
		{
			topics: [
				said("Door", [{ of: shipped.id, table: [["Part"], ["Brass pin"]] }]),
			],
		},
	);
	expect(documentText(html, "table")).toContain("Brass pin");
});

test("counts a line that names a ghost, and keeps in source words what it names", async () => {
	const html = await pageOf(
		[change("hinge"), decision, change("memo", { kind: "note" })],
		{},
		{
			topics: [
				said("Door", [
					{ of: ["hinge", "private-key-ghost"], title: "Lost" },
					{ of: "memo", title: "Lost note" },
				]),
			],
			decided: [{ of: [decision.id, "private-key-ghost"], title: "Lost too" }],
		},
	);
	const text = documentText(html, "body");
	expect(text).toContain("3 lines of the agent’s left out");
	expect(text).toContain("Source words for hinge");
	expect(text).toContain(decision.title);
	expect(text).not.toContain("Lost");
});

test("leaves out, and counts, a line over an item that an earlier line took", async () => {
	const html = await pageOf(
		[
			change("hinge"),
			change("latch", {
				sources: [{ label: "Latch log", url: "https://example.org/latch" }],
			}),
			{ ...decision, id: "oil", title: "Source oil" },
			{ ...decision, id: "wick", title: "Source wick" },
		],
		{},
		{
			topics: [
				said("Door", ["hinge"]),
				said("Gate", [{ of: ["hinge", "latch"], title: "Both mended" }]),
			],
			decided: [
				{ of: "oil", title: "Oil stays" },
				{ of: ["oil", "wick"], title: "Both decided" },
			],
		},
	);
	const gate = sectionOf(html, "Gate headline");
	expect(gate).toContain("Source words for latch");
	expect(gate).toContain("Latch log");
	const text = documentText(html, "body");
	expect(text).toContain("Source wick");
	expect(text).toContain("2 lines of the agent’s left out");
	expect(text).not.toContain("Both");
});

test("marks as claimed only what the agent worded, and keeps a left change in the topic of its group's name", async () => {
	const html = await pageOf(
		[
			decision,
			change("plain"),
			change("reworded"),
			change("left", { group: "Records" }),
			change("apart", { group: "Hearth" }),
		],
		{},
		{
			topics: [
				said("Records", ["plain", { of: "reworded", title: "Agent title" }]),
			],
			decided: [{ of: decision.id, title: "The catalogues stay" }],
		},
	);
	const claims = (text: string | undefined) =>
		text?.match(/\bClaimed: an agent['’]s words\b/g) ?? [];
	expect(claims(sectionOf(html, "Agent title"))).toHaveLength(1);
	expect(claims(sectionOf(html, "Source words for apart"))).toHaveLength(0);
	expect(claims(documentText(html, "body"))).toHaveLength(3);
	expect(sectionOf(html, "Source words for left")).toContain(
		"Records headline",
	);
});
