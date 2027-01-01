import { expect, test } from "bun:test";
import { join } from "node:path";
import {
	field,
	maestro,
	root,
	textField,
	useWorkspace,
} from "../acceptance/cli";

useWorkspace();

const readAt = "2027-01-03T08:17:00+05:30";
const changedAt = "2027-01-02T18:43:00+05:30";
const source = { label: "Keeper's paper log" };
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
	replied: null,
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

async function performDay(items: readonly unknown[], over = {}) {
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
	const ran = await maestro([
		"perform",
		"classics.digest",
		"--day",
		path,
		"--json",
	]);
	expect(ran.out, ran.err).not.toBe("");
	const result: unknown = JSON.parse(ran.out);
	return result;
}

async function pageOf(items: unknown[], over = {}) {
	const result = await performDay(items, over);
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
		{ ...decision, sources: [source, { label: "Scanned catalogue", url }] },
		question,
		{
			...decision,
			id: "private-key-literal",
			title: "Keep the <em>proof</em> label",
			at: "2027-01-02T20:05Z",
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
		sources: [{ label: "Night shift notebook" }],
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
			sources: [{ label: "Ticket OBS-1" }],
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
	sources: [source, { label: "Rope file", url: "https://example.org/rope" }],
};
const replied = {
	...question,
	id: "private-key-replied",
	title: "Which lamp oil?",
	at: null,
	replied: "Ines, 2027-01-02T20:00:00+05:30",
};

test("copies each answer under its ticket or its sources, and the rest as open", async () => {
	const html = await pageOf(
		[
			decision,
			replied,
			ticketed,
			unticketed,
			{ ...ticketed, id: "private-key-last" },
		],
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

test("keeps a replied question whole and gives it nothing to answer", async () => {
	const html = await pageOf([
		decision,
		replied,
		{ ...replied, id: "private-key-timed", at: changedAt },
		{ ...decision, id: "private-key-second", title: "Doors stay shut" },
	]);
	const rows = rowsOf(html);
	const [row = "", timed = ""] = rows.filter((text) =>
		text.includes("Which lamp oil?"),
	);
	const [before = "", after = ""] = timed.split("18:43");
	expect(row).toStartWith(before);
	expect(row).toEndWith(after);
	const inPlaceOfTime = row.slice(before.length, row.length - after.length);
	expect(["", "null"]).not.toContain(inPlaceOfTime.trim());
	for (const fact of [
		replied.replied,
		"Which shelf gets the lantern until spring?",
		"Keeper's paper log",
		"The sill stays clear",
		"Children cannot reach it there",
	]) {
		expect(row).toContain(fact);
	}
	const tags = rows.map((text) => text.match(/^D\d/)?.[0]);
	expect(tags.filter(Boolean)).toEqual(["D1", "D2"]);
	expect(rows.find((text) => text.startsWith("D2"))).toContain(
		"Doors stay shut",
	);
	expect(treeOf(html).querySelectorAll("textarea")).toEqual([]);
	expect(html).not.toContain('id="copy"');
});

test("settles a day with only open questions without a page", async () => {
	expect(await performDay([question])).toMatchObject({
		status: "ok",
		outputs: { page: [] },
	});
});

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
