import { expect } from "bun:test";

export const carrying = (...needles: string[]) =>
	expect.stringMatching(
		new RegExp(
			// A needle-less carrying still wants a non-blank text.
			`(?=[\\s\\S]*\\S)${needles
				.map((n) => `(?=[\\s\\S]*${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`)
				.join("")}`,
		),
	);
