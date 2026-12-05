/** The most words in one requirement. */
export const MAX_REQUIREMENT_WORDS = 30;
/** The words an EARS requirement opens with, one per pattern. */
const EARS_OPENERS = ["The", "When", "While", "If", "Where"];
const SHALL = /\bshall\b/gi;
/** A word that starts a condition, which belongs before the `shall`. */
const CONDITION = /\b(when|if|unless)\b/i;
const CODE_SPAN = /`[^`]*`/g;

/** Each way `requirement` breaks the EARS shape: its opening word, one `shall`, no condition after it, its length. */
function earsFaults(requirement: string): string[] {
	const words = requirement.trim().split(/\s+/);
	const [opener = ""] = words;
	const shalls = requirement.match(SHALL)?.length ?? 0;
	const afterShall = requirement
		.replace(CODE_SPAN, "")
		.split(SHALL)
		.slice(1)
		.join(" ");
	const faults: string[] = [];
	if (!EARS_OPENERS.includes(opener))
		faults.push(`it opens with "${opener}", not ${EARS_OPENERS.join(", ")}`);
	if (shalls !== 1) faults.push(`it has ${shalls} "shall", not one`);
	if (CONDITION.test(afterShall))
		faults.push('it has a condition after "shall"');
	if (words.length > MAX_REQUIREMENT_WORDS)
		faults.push(`it runs ${words.length} words, over ${MAX_REQUIREMENT_WORDS}`);
	return faults;
}

/** A finding for each of `requirements` that breaks the EARS shape, naming it `R1` on by position. */
export const earsFindings = (requirements: string[]) =>
	requirements.flatMap((requirement, i) => {
		const faults = earsFaults(requirement);
		return faults.length
			? [
					`R${i + 1} breaks the EARS shape: ${faults.join("; ")}. Rewrite it as one behaviour per requirement.`,
				]
			: [];
	});

/** `finding` as a finding of child `n` of a split, 1-based. */
export const ofChild = (title: string, n: number, finding: string) =>
	`Child ${n} ("${title}"): ${finding}`;

/** The exit code of a check that ran and found requirements off the EARS shape. */
const FINDINGS_EXIT = 1;
/** The exit code for input that is not a plan JSON with a requirements list; the host reads it as `failed`. */
const USAGE_EXIT = 3;

const isTexts = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every((r) => typeof r === "string");

/**
 * The EARS findings of the plan JSON `text`: those of `spec.requirements`, or of each child's `requirements` for a
 * plan whose verdict is `split`; `undefined` when it holds no such lists of strings.
 */
function findingsOf(text: string): string[] | undefined {
	const plan = JSON.parse(text) as {
		verdict?: unknown;
		spec?: { requirements?: unknown };
		children?: { title?: unknown; requirements?: unknown }[];
	} | null;
	if (plan?.verdict === "split") {
		const { children } = plan;
		if (!Array.isArray(children)) return undefined;
		if (!children.every((c) => isTexts(c?.requirements))) return undefined;
		return children.flatMap((c, i) =>
			earsFindings(c.requirements as string[]).map((f) =>
				ofChild(String(c.title), i + 1, f),
			),
		);
	}
	const requirements = plan?.spec?.requirements;
	return isTexts(requirements) ? earsFindings(requirements) : undefined;
}

/** Prints each requirement of the plan JSON on standard input that breaks the EARS shape, and exits 1 if any. */
async function main(): Promise<number> {
	let findings: ReturnType<typeof findingsOf>;
	try {
		findings = findingsOf(await Bun.stdin.text());
	} catch (error) {
		console.error(`standard input: ${(error as Error).message}`);
		return USAGE_EXIT;
	}
	if (!findings) {
		console.error(
			"standard input: no spec.requirements or children[].requirements list. Pipe the whole plan JSON in",
		);
		return USAGE_EXIT;
	}
	for (const finding of findings) console.log(finding);
	return findings.length ? FINDINGS_EXIT : 0;
}

if (import.meta.main) process.exit(await main());
