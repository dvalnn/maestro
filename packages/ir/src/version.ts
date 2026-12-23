export function versionParts(
	version: string,
): { major: number; minor: number } | undefined {
	const match = /^(\d+)\.(\d+)$/.exec(version);
	return match
		? { major: Number(match[1]), minor: Number(match[2]) }
		: undefined;
}

/** The minor compares as a number, so 1.10 is later than 1.5. */
export const readsFrom = (irVersion: string, minor: number) =>
	(versionParts(irVersion)?.minor ?? -1) >= minor;
