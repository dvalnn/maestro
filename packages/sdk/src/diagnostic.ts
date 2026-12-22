import { basename, dirname } from "node:path";
import type { Diagnostic, SourceLocation } from "@maestro/ir";

/** A build error, carrying its diagnostic. `code` is `<prefix>.<case>`, from the sdk-spec Diagnostics catalogue. */
export class BuildError extends Error {
	override readonly name = "BuildError";
	readonly diagnostic: Diagnostic;

	constructor(diagnostic: Omit<Diagnostic, "severity" | "source">) {
		super(diagnostic.message);
		const source = callSite(this.stack ?? "");
		this.diagnostic = { ...diagnostic, severity: "error", source };
	}
}

const SDK_DIR = import.meta.dirname;
const FRAME = /^\s*at (?:.*? \()?(.+?):(\d+):(\d+)\)?$/;

// The SDK's modules sit directly in its src directory, and its tests and fixtures stand in for author code. In a bundle
// every frame is the bundle's, so the first is taken; the loader drops it.
const isSdkFrame = (file: string) =>
	dirname(file) === SDK_DIR && !basename(file).includes(".test.");

function callSite(stack: string): SourceLocation | undefined {
	for (const line of stack.split("\n")) {
		const match = FRAME.exec(line);
		if (match?.[1] && !isSdkFrame(match[1]))
			return {
				file: match[1],
				line: Number(match[2]),
				column: Number(match[3]),
			};
	}
}
