// Text helpers with no package import, so the failing-ticks hook can load them without the repo's dependencies.

export const message = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/** `text` in a code block of `language` whose fence no backtick run inside it can close. */
export const fenced = (text: string, language = "text") => {
	const runs = [...text.matchAll(/`+/g)].map((m) => m[0].length + 1);
	const fence = "`".repeat(Math.max(3, ...runs));
	return `${fence}${language}\n${text}\n${fence}`;
};
