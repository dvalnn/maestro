import { expect } from "bun:test";

/** Matches a non-blank text that holds every needle literally, in any order. */
export const carrying = (...needles: string[]) =>
	expect.stringMatching(
		new RegExp(
			// A needle-less carrying still wants a non-blank text.
			`(?=[\\s\\S]*\\S)${needles
				.map((n) => `(?=[\\s\\S]*${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`)
				.join("")}`,
		),
	);
