import { basename, dirname } from "node:path";
import type { Diagnostic, SourceLocation } from "@maestro/ir";

/**
 * The cause of each build error code, `<prefix>.<case>`, those of `parseIr` included. A host SDK merges in its own
 * (sdk-spec: Host SDK contract).
 */
export interface BuildCodes {
	/** An `assert` on a plain value is false. */
	"ASSERT.failed": unknown;
	/** A group's `max` is not a whole number of at least 1. */
	"BOUND.max": unknown;
	/** A `timeout` is neither a duration nor a whole number of milliseconds within the limit. */
	"BOUND.timeout": unknown;
	/** The build read the environment, the clock or randomness. */
	"BUILD.ambient": unknown;
	/** A composition's own code threw an error that carries no diagnostic, while it loaded or in its build function. */
	"BUILD.threw": unknown;
	/** Two builds with the same params gave different IR. */
	"BUILD.unstable": unknown;
	/** A composition without ports declares no examples, or one with ports declares some. */
	"CFG.examples": unknown;
	/** A composition refuses the value of a param, or params that do not go together. */
	"CFG.param": unknown;
	/** The IR breaks a structural rule, such as a cycle, an unfed input or an edge that leaves a group body. */
	"IR.graph": unknown;
	/** The IR names a node, a port or a shared schema that it does not declare. */
	"IR.ref": unknown;
	/** The IR does not match its JSON Schema. */
	"IR.schema": unknown;
	/** The IR's `irVersion` is malformed, or a version this maestro does not read. */
	"IR.version": unknown;
	/** A condition is not a Bool output of a node, or a group's condition reads a node outside its body. */
	"REF.bool": unknown;
	/** A Ref is used in another build, or outside the body of its group. */
	"REF.escape": unknown;
	/** A `use` gives a param a Ref. */
	"REF.param": unknown;
	/** A Ref or a node's result is used where a plain value or a port is needed. */
	"REF.value": unknown;
	/** A node constructor is called outside a build, or a build starts inside another. */
	"SCOPE.build": unknown;
	/** Two nodes or scopes share an id, or two exported compositions share a name. */
	"SCOPE.duplicate": unknown;
	/** A function is not an export the loader can name, or is exported under several names. */
	"SCOPE.export": unknown;
	/** Two items of a group share a key. */
	"SCOPE.key": unknown;
	/** A name is malformed, reserved or already taken, or no exported composition has it. */
	"SCOPE.name": unknown;
	/** A composition with ports is built as the root. */
	"SCOPE.ports": unknown;
	/** An approval's answer type is neither a list of options nor an unlimited text, or its option list is unfit. */
	"TYPE.answer": unknown;
	/** `readJson` gets a Ref that is not a JSON file. */
	"TYPE.artifact": unknown;
	/** A group's items are neither a list nor a Ref to one. */
	"TYPE.items": unknown;
	/** `lookup` into an array gets a string key. */
	"TYPE.key": unknown;
	/** A plain value is not JSON. */
	"TYPE.literal": unknown;
	/** A group's body, or a loop's `init`, does not give the node results the group needs. */
	"TYPE.member": unknown;
	/** A call lacks its options argument, or gets options it does not take. */
	"TYPE.options": unknown;
	/** `or` gets a Ref as its fallback, or is called on a group's results. */
	"TYPE.or": unknown;
	/** A `get` path goes into a list, or names a field the type does not have. */
	"TYPE.path": unknown;
	/** The ports fed or returned are not those the call needs, or a code node declares an `Optional` output. */
	"TYPE.ports": unknown;
	/** An approval's prompt names something that is no input, or an input that is or holds an artifact. */
	"TYPE.prompt": unknown;
	/** A reducer gets neither a group's results nor a non-empty list of node outputs. */
	"TYPE.reducer": unknown;
	/** A composition's build returns neither a node nor a node's output. */
	"TYPE.result": unknown;
	/** A step's outputs differ from the state it carries, or the state has a port with a reserved name. */
	"TYPE.state": unknown;
}

export type BuildCode = keyof BuildCodes;

/** A build error, carrying its diagnostic. */
export class BuildError extends Error {
	override readonly name = "BuildError";
	readonly diagnostic: Diagnostic & { code: BuildCode };

	constructor(
		diagnostic: Omit<Diagnostic, "code" | "severity" | "source"> & {
			code: BuildCode;
		},
	) {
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
