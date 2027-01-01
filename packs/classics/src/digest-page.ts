/// <reference path="./md.d.ts" />
import type {
	Day,
	Decided,
	Item,
	Option,
	Pending,
	Reply,
	Source,
	Waits,
} from "./digest";
import FONT from "./digest/cantarell.woff2" with { type: "bytes" };
import LICENCE from "./digest/cantarell-OFL.txt" with { type: "text" };
import COPY from "./digest/copy.js" with { type: "text" };
import STYLE from "./digest/page.css" with { type: "text" };
import START from "./digest/start.js" with { type: "text" };
import {
	type Change,
	isQuiet,
	type Laid,
	layOut,
	type Row,
	type Tagged,
	type Topic,
	tagged,
} from "./digest-lay";

type Named = { id: string; topic: Topic };

const LISTED = 3;
const SEATS_PER_ROW = 6;

const esc = Bun.escapeHTML;
const each = <T>(items: readonly T[], draw: (item: T, i: number) => string) =>
	items.map(draw).join("");
const prose = (text: string) =>
	esc(text).replaceAll(/`([^`]+)`/g, "<code>$1</code>");
const maybe = (text: string | undefined, draw: (html: string) => string) =>
	text ? draw(prose(text)) : "";
const attribute = (name: string, value?: string) =>
	value ? ` ${name}="${esc(value)}"` : "";
const paragraph = (text?: string) => maybe(text, (html) => `<p>${html}</p>`);

const isShipped = (change: Change) => change.kind === "shipped";
const changesOf = ({ rows }: Topic) => rows.flatMap((row) => row.items);

function longDate(date: string) {
	const parts = new Intl.DateTimeFormat("en-GB", {
		weekday: "long",
		day: "numeric",
		month: "long",
		year: "numeric",
		timeZone: "UTC",
	}).formatToParts(new Date(date));
	const part = (type: Intl.DateTimeFormatPartTypes) =>
		parts.find((p) => p.type === type)?.value ?? "";
	const day = `${part("day")} ${part("month")}`;
	return { iso: date, weekday: part("weekday"), day, year: part("year") };
}
type LongDate = ReturnType<typeof longDate>;

// Cut from the text, not parsed: a parsed time would leave the project's own offset.
function timeOn(today: LongDate, time: string) {
	const [date = "", clock = ""] = time.split("T");
	const minutes = clock.slice(0, "21:05".length);
	return date === today.iso ? minutes : `${longDate(date).day}, ${minutes}`;
}

// `.out` is a flex box, which drops the spaces around a `<code>` that is its direct child.
const sourceLink = ({ label, url }: Source) => {
	const words = `<span>${prose(label)}</span>`;
	return url
		? `<a class="out" href="${esc(url)}">${words}</a>`
		: `<span class="out">${words}</span>`;
};

const sourceLine = (sources: readonly Source[]) =>
	sources.length ? `<p class="src">${each(sources, sourceLink)}</p>` : "";

const stamp = ({ at }: Item, today: LongDate) =>
	`<p class="dim">${at === null ? "Its source gives no time" : timeOn(today, at)}</p>`;

const list = (rows: [term: string, html: string][]) =>
	rows.length
		? `<dl>${each(rows, ([term, html]) => `<div><dt>${term}</dt><dd>${html}</dd></div>`)}</dl>`
		: "";

const details = (rows: [term: string, html: string][], table = "") =>
	rows.length || table ? `<div class="side">${table}${list(rows)}</div>` : "";

// Strings: a landed change swings, and one that has not landed is a ring on a still string.

const LENGTH = 1000;
const THIRD = 0.3645;

// The faint curves drawn under a swing, each at its share of the swing's height.
const ECHOES = [
	{ opacity: 0.5, share: 0.552 },
	{ opacity: 0.38, share: 0.1 },
	{ opacity: 0.28, share: -0.351 },
	{ opacity: 0.2, share: -0.8 },
];

function swing(count: number, width: number, height: number) {
	const near = (width * THIRD).toFixed(1);
	const far = (width * (1 - THIRD)).toFixed(1);
	const bows = Array.from({ length: count }, (_, i) => {
		const rise = (i % 2 ? height : -height).toFixed(1);
		return `c${near} ${rise} ${far} ${rise} ${width.toFixed(1)} 0`;
	});
	return `M0 50${bows.join("")}`;
}

function stringOf(topic: Topic, longest: number, height: number) {
	const changes = changesOf(topic);
	const width = LENGTH / longest;
	const landed = changes.filter(isShipped).length;
	const end = (width * changes.length).toFixed(1);
	const echoes = each(
		ECHOES,
		({ opacity, share }) =>
			`<path style="opacity:${opacity}" class="was" d="${swing(landed, width, height * share)}"/>`,
	);
	const rings = each(
		changes.slice(landed),
		(_, i) => `M${(width * (landed + i + 0.5)).toFixed(1)} 50h0`,
	);
	const swinging = landed
		? `${echoes}<path d="${swing(landed, width, height)}"/>`
		: "";
	const still = rings
		? `<path d="M${(width * landed).toFixed(1)} 50H${end}"/><path class="ring" d="${rings}"/><path class="eye" d="${rings}"/>`
		: "";
	return `<span class="string"><svg viewBox="0 0 ${LENGTH} 100" preserveAspectRatio="none" aria-hidden="true"><path class="spare" d="M${end} 50H${LENGTH}"/>${swinging}${still}<path class="peg" d="M${end} 50h0"/></svg></span>`;
}

const cord = (landed: boolean) =>
	`<svg class="cord" viewBox="-12 -8 24 16" aria-hidden="true"><use href="#${landed ? "full" : "open"}"/></svg>`;

const CORDS =
	'<svg width="0" height="0" class="hid" aria-hidden="true"><g id="full"><path class="was" d="M-11 0c4 -2 7 -2 11 0c4 2 7 2 11 0"/><path d="M-11 0c4 -6.1 7 -6.1 11 0c4 6.1 7 6.1 11 0"/></g><g id="open"><path d="M-11 0H-3M3 0H11"/><circle r="2.8"/></g></svg>';

const THEME =
	'<button type="button" class="theme js" aria-label="Switch to light or dark colours"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path class="moon" d="M19.5 14.6A8 8 0 0 1 9.4 4.5a8 8 0 1 0 10.1 10.1Z"/><g class="sun"><circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/></g></svg></button>';

const PEN =
	'<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M4 20l1-4.5L16.5 4 20 7.5 8.5 19zM14 6.5l3.5 3.5"/></svg>';

const stateOf = (change: Change) =>
	isShipped(change) ? "landed" : "not landed yet";

function countsOf(changes: Change[]) {
	const landed = changes.filter(isShipped).length;
	const moved = changes.length - landed;
	return [
		...(landed ? [`${landed} landed`] : []),
		...(moved ? [`${moved} not landed yet`] : []),
	].join(", ");
}

const isWorded = ({ words: { small: _, ...words } }: Row<unknown>) =>
	Object.values(words).some((value) => value?.length);

const CLAIMED = '\n<p class="dim">Claimed: an agent’s words</p>\n';

const titleOf = ({ words }: Row<unknown>, items: readonly Item[]) =>
	words.title
		? prose(words.title)
		: items.map(({ title }) => prose(title)).join("; ");

const bodyOf = ({ words }: Row<unknown>, items: readonly Item[]) =>
	words.text
		? paragraph(words.text)
		: each(items, ({ body }) => paragraph(body));

const stampsOf = (items: readonly Item[], today: LongDate) =>
	[...new Set(items.map((item) => stamp(item, today)))].join("");

const sourcesOf = ({ cited }: Row<unknown>, items: readonly Item[]) => {
	const all = [...items.flatMap((item) => item.sources), ...cited];
	const unique = new Map(all.map((s) => [JSON.stringify([s.label, s.url]), s]));
	return sourceLine([...unique.values()]);
};

const fact = (term: string, words: (string | undefined)[]) =>
	words.flatMap((w): [string, string][] => (w ? [[term, prose(w)]] : []));

function factsOf({ words }: Row<unknown>, items: readonly Change[]) {
	const shipped = items.filter((c) => c.kind === "shipped");
	const moved = items.filter((c) => c.kind === "moved");
	const pairs = words.pairs ?? [];
	return [
		...fact(
			"State",
			moved.map((c) => c.state),
		),
		...fact("Before", words.was ? [words.was] : shipped.map((c) => c.was)),
		...fact("After", words.now ? [words.now] : shipped.map((c) => c.now)),
		...pairs.map(([term, value]): [string, string] => [
			prose(term),
			prose(value),
		]),
	];
}

const cells = (tag: "th" | "td", row: string[]) =>
	`<tr>${each(row, (cell) => `<${tag}>${prose(cell)}</${tag}>`)}</tr>`;

function tableOf({ words }: Row<unknown>) {
	const [head, ...rest] = words.table ?? [];
	return head
		? `<table><thead>${cells("th", head)}</thead><tbody>${each(rest, (row) => cells("td", row))}</tbody></table>`
		: "";
}

const marksOf = (changes: readonly Change[]) =>
	each(
		[...new Map(changes.map((c) => [stateOf(c), c]))],
		([state, c]) => `${cord(isShipped(c))}<span class="hid">${state}</span>`,
	);

const changeRow =
	(topicId: string, today: LongDate) => (row: Row<Change>, i: number) => {
		const { items } = row;
		const words = `<h2>${titleOf(row, items)}</h2>${bodyOf(row, items)}${stampsOf(items, today)}${sourcesOf(row, items)}`;
		return `<li id="${topicId}-${i + 1}"><div class="mark">${marksOf(items)}</div><div class="t">${words}</div>${details(factsOf(row, items), tableOf(row))}</li>`;
	};

const sayOf = ({ name, said }: Topic) =>
	said
		? `<h1>${prose(said.title)}</h1>${maybe(said.text, (t) => `<p class="say">${t}</p>`)}${CLAIMED}`
		: `<h1>${prose(name)}</h1>`;

const topicSection =
	(today: LongDate, longest: number) =>
	({ id, topic }: Named) =>
		`<main class="page topic" id="${id}"><header class="hall"><div class="w"><p class="bar"><a href="#b${id}">${today.weekday}, ${today.day}</a>${THEME}</p>${sayOf(topic)}${stringOf(topic, longest, 25.9)}<p class="key">${countsOf(changesOf(topic))}</p></div></header>
<div class="w"><ul class="rows">${each(topic.rows, changeRow(id, today))}</ul></div></main>`;

const changeLink = (topicId: string) => (row: Row<Change>, i: number) =>
	`<li>${cord(row.items.every(isShipped))}<a href="#${topicId}-${i + 1}">${titleOf(row, row.items)}</a></li>`;

const restLink = (id: string, rest: number) =>
	rest > 0 ? `<li><span></span><a href="#${id}">and ${rest} more</a></li>` : "";

const topicRow = ({ id, topic }: Named) =>
	`<li id="b${id}"><div class="mark">${countsOf(changesOf(topic))}</div><div class="t"><h3><a href="#${id}">${prose(topic.name)}</a></h3></div><div class="side"><ul class="names">${each(topic.rows.slice(0, LISTED), changeLink(id))}${restLink(id, topic.rows.length - LISTED)}</ul></div></li>`;

const changedSection = (topics: Named[]) =>
	topics.length
		? `<section><h2>What changed</h2>${topics.some(({ topic }) => topic.said) ? CLAIMED : ""}<details class="index"><summary>Every change by name</summary><ul>${each(topics, ({ id, topic }) => each(topic.rows, changeLink(id)))}</ul></details><ul class="rows">${each(topics, topicRow)}</ul></section>`
		: "";

const topicStrings = (topics: Named[], longest: number) =>
	topics.length
		? `<ul class="strings" style="--n:${topics.length}" aria-label="The day’s topics, a string for each">${each(
				topics,
				({ id, topic }) =>
					`<li><a href="#${id}" aria-label="${esc(topic.name)}: ${countsOf(changesOf(topic))}"><span class="name">${prose(topic.name)}</span>${stringOf(topic, longest, 20.3)}</a></li>`,
			)}</ul>`
		: "";

const whyOf = (label: string, recommend: Waits["recommend"]) =>
	recommend?.label === label ? recommend.why : undefined;

const recommendation = (why: string) =>
	`<span class="rec"><b>Recommended</b>${maybe(why, (w) => `: ${w}`)}</span>`;

const optionWords = ({ text, effect }: Option, why?: string) =>
	`${prose(text)}${maybe(effect, (e) => `<span class="rec">${e}</span>`)}${why === undefined ? "" : recommendation(why)}`;

const optionButton =
	({ recommend }: Waits) =>
	(option: Option) => {
		const { label, effect } = option;
		const why = whyOf(label, recommend);
		return `<li><button type="button" class="opt${why === undefined ? "" : " best"}" aria-pressed="false" value="${esc(label)}"${attribute("data-effect", effect)}><b>${prose(label)}</b><span>${optionWords(option, why)}</span></button></li>`;
	};

const sourceName = ({ label, url }: Source) =>
	url ? `${label}, ${url}` : label;

const questionSheet =
	(today: LongDate) =>
	({ tag, item }: Tagged<Waits>) => {
		const { title, text, body, about, sources, options } = item;
		const [ticket] = about;
		const [first, ...rest] = sources;
		const belongs = ticket
			? `ticket ${ticket}`
			: `no ticket; from ${sources.map(sourceName).join("; ")}`;
		const asked = text ? `${title}\n${text}` : title;
		const data = [
			attribute("data-tag", tag),
			attribute("data-q", asked),
			attribute("data-about", belongs),
			attribute("data-why", body),
			attribute("data-ticket", ticket),
			attribute("data-nth", item.name),
		].join("");
		return `<article class="q" id="${tag}" tabindex="-1"${data}><p class="kick"><span class="tag">${tag}</span>${maybe(item.name, (n) => `<span>${n}</span>`)}${sourceLink(first)}</p><h3>${prose(title)}</h3>${paragraph(text)}${paragraph(body)}${stamp(item, today)}${sourceLine(rest)}<ul class="opts" style="--n:${options.length}">${each(options, optionButton(item))}<li class="own js">${PEN}<textarea rows="1" placeholder="Or in your own words" aria-label="Your own words on ${tag}"></textarea><button type="button" class="next" hidden>Next</button></li></ul></article>`;
	};

const answerRow = ({ tag, item }: Tagged<Waits>) =>
	`<li><button type="button"><span class="n">${tag}</span><span class="what"><span>${prose(item.title)}</span><span class="words"></span></span><b></b></button></li>`;

const answerSheet = (open: Tagged<Waits>[]) =>
	`<article class="sum js${open.length > SEATS_PER_ROW ? " long" : ""}" tabindex="-1" aria-label="Your answers"><h3>Your answers</h3><p id="said" role="status"></p><ul>${each(open, answerRow)}</ul><textarea id="out" readonly hidden aria-label="Your answers, to copy by hand" rows="6"></textarea><button type="button" id="copy" disabled>Copy</button></article>`;

const seat = ({ tag }: Tagged<Waits>, i: number) => {
	const rise = i % 2 ? 45.3 : -45.3;
	return `<button type="button" class="seat"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path class="still" d="M-1 50H101"/><path class="ring" d="M50 50h0"/><path class="eye" d="M50 50h0"/><path class="wave" d="M0 50c36.4 ${rise} 63.6 ${rise} 100 0"/></svg><span><span class="n">${tag}</span> <b></b></span></button>`;
};

function seatLine(open: Tagged<Waits>[]) {
	const across = Math.min(open.length, SEATS_PER_ROW);
	const rows = Math.ceil(open.length / SEATS_PER_ROW);
	return `<nav class="line js" aria-label="Questions" style="--across:${across}">${each(open, seat)}<button type="button" class="seat end" style="grid-area:1/${across + 1}/span ${rows}"><b></b><span><span class="n">Copy</span></span></button></nav>`;
}

const openSection = (open: Tagged<Waits>[], day: Day, today: LongDate) =>
	open.length
		? `<section class="waits" id="waits" tabindex="-1"><h2>Waits on you</h2><p class="hint">Open at ${timeOn(today, day.asOf)}; some may be settled since.</p>
<div class="score">${each(open, questionSheet(today))}${answerSheet(open)}</div>
${seatLine(open)}
<p class="hint tell">Or tell an agent “${today.day}, A1” and your answer. <span class="kbd js">By keyboard: a letter answers, W writes, ← → turn.</span></p></section>`
		: `<section class="waits none" id="waits"><h2>No open question waits on you</h2></section>`;

const pendingRow = (today: LongDate) => (item: Pending) =>
	`<li><span>${prose(item.title)}</span>${maybe(item.body, (b) => `<span class="dim">${b}</span>`)}${item.at === null ? "" : stamp(item, today)}${each(item.sources, sourceLink)}</li>`;

const pendingSection = (pending: Pending[], today: LongDate) =>
	pending.length
		? `<section><h2>Waits, with no question</h2><ul class="quiet">${each(pending, pendingRow(today))}</ul></section>`
		: "";

const undoOf = (items: readonly Decided[]) =>
	each(items, ({ undo }) => maybe(undo, (u) => `<p>${u}</p>`));

const decisionSide = (row: Row<unknown>, items: readonly Decided[]) => {
	const undo = undoOf(items);
	const undone = undo && `<p class="undo">To undo</p>${undo}`;
	const side = `${undone}${tableOf(row)}${list(factsOf(row, []))}`;
	return side ? `<div class="side">${side}</div>` : "";
};

const decisionRow = (today: LongDate) => (row: Row<Tagged<Decided>>) => {
	const items = row.items.map((d) => d.item);
	const tags = each(row.items, ({ tag }) => `<span class="tag">${tag}</span> `);
	const words = `<h3>${titleOf(row, items)}</h3>${bodyOf(row, items)}${stampsOf(items, today)}${sourcesOf(row, items)}`;
	return `<li><div class="mark">${tags}</div><div class="t">${words}</div>${decisionSide(row, items)}</li>`;
};

const decisionRows = (rows: Row<Tagged<Decided>>[], today: LongDate) =>
	rows.length ? `<ul class="rows">${each(rows, decisionRow(today))}</ul>` : "";

function smallFold(small: Row<Tagged<Decided>>[], today: LongDate) {
	const count = small.flatMap((row) => row.items).length;
	return count
		? `<details class="fold"><summary>${count} small decision${count === 1 ? "" : "s"}</summary>${decisionRows(small, today)}</details>`
		: "";
}

const decidedSection = ({ decisions, small }: Laid, today: LongDate) =>
	decisions.length || small.length
		? `<section class="decided"><div class="w"><h2>Claimed as decided without you</h2>${[...decisions, ...small].some(isWorded) ? CLAIMED : ""}<p class="dim">Each rests on an agent’s word, so check it at its source. To overrule one, tell an agent “${today.day}, D1” and what you want.</p>${decisionRows(decisions, today)}${smallFold(small, today)}</div></section>`
		: "";

const lossOf = (reply: Reply | undefined, refused: number) => {
	if (!reply)
		return '<p class="key">No agent worded this day: it stands in its sources’ words.</p>';
	const lines = refused === 1 ? "line" : "lines";
	return refused
		? `<p class="key">${refused} ${lines} of the agent’s left out, for naming what they could not word.</p>`
		: "";
};

const total = (landed: boolean, count: number, words: string) =>
	count
		? `<span>${cord(landed)}<span><b>${count}</b> ${words}</span></span>`
		: "";

const totals = (changes: Change[]) => {
	const landed = changes.filter(isShipped).length;
	return `${total(true, landed, "landed")}${total(false, changes.length - landed, "not yet")}`;
};

const headOf = ({ project }: Day, { day }: LongDate) =>
	`<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(project)} · ${day}</title><script>${START}</script><style>
/*
${LICENCE}*/
@font-face{font-family:Cant;font-weight:100 800;src:url(data:font/woff2;base64,${Buffer.from(FONT).toString("base64")})}
${STYLE}</style></head>`;

/** The whole page, or `undefined` for a quiet day. Without a `reply`, the facts stand alone. */
export function pageOf(day: Day, reply?: Reply): string | undefined {
	if (isQuiet(day)) return undefined;
	const { items, project, mention, asOf, foot } = day;
	const laid = layOut(day, reply);
	const changes = laid.topics.flatMap(changesOf);

	const date = longDate(day.date);
	const readAt = timeOn(date, asOf);
	const questions = items.filter((i) => i.kind === "waits");
	const open = tagged("A", questions);
	const pending = items.filter((i) => i.kind === "pending");
	const topics = laid.topics.map((topic, i) => ({
		id: `t-${i + 1}`,
		topic,
	}));
	const longest = Math.max(...laid.topics.map((t) => changesOf(t).length));

	const data = [
		attribute("data-project", project),
		attribute("data-day", `${date.weekday} ${date.day} ${date.year}`),
		attribute("data-asof", readAt),
		attribute("data-mention", mention),
	].join("");
	const waiting = open.length
		? `<a href="#waits">${open.length} question${open.length === 1 ? "" : "s"} for you</a>`
		: "";
	const hero = `<div class="hero"><p class="bar"><span><b>${prose(project)}</b> daily digest</span></p><h1>${date.weekday}, <span>${date.day} ${date.year}</span></h1><p class="key">${totals(changes)}${waiting}</p>${topicStrings(topics, longest)}<p class="key">Facts read at ${readAt}</p>${lossOf(reply, laid.refused)}</div>`;
	const front = `<main class="page${open.length > SEATS_PER_ROW ? " many" : ""}" id="index"><header class="hall"><div class="w cols">${THEME}${hero}${openSection(open, day, date)}</div></header>
<div class="w">${pendingSection(pending, date)}${changedSection(topics)}</div>${decidedSection(laid, date)}
<div class="w"><footer>${prose(foot ?? "")}</footer></div></main>`;
	return `<!doctype html><html lang="en"${data}>${headOf(day, date)}<body>${CORDS}${each(topics, topicSection(date, longest))}${front}<script>${COPY}</script></body></html>
`;
}
