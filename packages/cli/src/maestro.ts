#!/usr/bin/env bun
import { writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { isatty } from "node:tty";
import { messageOf } from "@maestro/ir";
import { main } from "./cli";
import type { Answer } from "./command";
import { loadDotenv } from "./config";
import { builtinHosts } from "./hosts";
import { EXIT } from "./output";
import { startPager } from "./pager";
import { fullScreen } from "./screen";
import { selfCommandOf } from "./session";

const STDIN_FD = 0;
// Synchronous writes: `process.exit` drops what an async write to a slow pipe has not yet flushed.
const STDOUT_FD = 1;
const STDERR_FD = 2;
const UNSIZED_TERMINAL = { columns: 80, rows: 24 };

const PAUSE = new Int32Array(new SharedArrayBuffer(4));
const FULL_PIPE_WAIT_MS = 1;

// Waits synchronously while a non-blocking pipe is full; a reader that has gone away ends the process quietly,
// with `process.exitCode` or 0.
function emit(fd: number, data: string | Uint8Array): void {
	let rest = typeof data === "string" ? Buffer.from(data) : data;
	try {
		while (rest.length > 0) {
			try {
				rest = rest.subarray(writeSync(fd, rest));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
				Atomics.wait(PAUSE, 0, 0, FULL_PIPE_WAIT_MS);
			}
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
		process.exit();
	}
}

// The terminal echoes a Ctrl+C itself while stderr is redirected, so its line is ended on stdout too.
function endQuestionLine(): void {
	emit(STDERR_FD, "\n");
	if (!isatty(STDERR_FD) && isatty(STDOUT_FD)) emit(STDOUT_FD, "\n");
}

// readline reads the keys itself only when stderr is a terminal. Otherwise Ctrl+C arrives as a SIGINT to the process.
async function confirm(question: string): Promise<Answer> {
	const { stdin, stderr } = process;
	const lines = createInterface({ input: stdin, output: stderr });
	const { promise, resolve } = Promise.withResolvers<Answer | "ended">();
	const interrupt = () => {
		process.exitCode = EXIT.interrupted;
		resolve("interrupted");
	};
	lines.once("SIGINT", interrupt);
	process.once("SIGINT", interrupt);
	lines.once("close", () => resolve("ended"));
	lines.question(`${question} [y/N] `, (text) =>
		resolve(/^y/i.test(text) ? "yes" : "no"),
	);
	const answer = await promise;
	process.off("SIGINT", interrupt);
	lines.close();
	if (answer === "yes" || answer === "no") return answer;
	endQuestionLine();
	return answer === "ended" ? "no" : answer;
}

// The release binary is built not to autoload a `.env` from the cwd; a run through `bun` still does.
try {
	loadDotenv(process.env);
} catch (error) {
	emit(STDERR_FD, `${messageOf(error)}\n`);
	process.exit(EXIT.failed);
}

process.exit(
	await main(process.argv.slice(2), {
		hosts: builtinHosts(process.env),
		cwd: process.cwd(),
		env: process.env,
		stdout: (line) => emit(STDOUT_FD, `${line}\n`),
		stdoutBytes: (bytes) => emit(STDOUT_FD, bytes),
		stderrBytes: (bytes) => emit(STDERR_FD, bytes),
		stderr: (line) => emit(STDERR_FD, `${line}\n`),
		confirm: process.stdin.isTTY ? confirm : undefined,
		terminal: isatty(STDOUT_FD)
			? () => ({
					columns: process.stdout.columns || UNSIZED_TERMINAL.columns,
					rows: process.stdout.rows || UNSIZED_TERMINAL.rows,
				})
			: undefined,
		stderrTerminal: isatty(STDERR_FD)
			? () => ({
					columns: process.stderr.columns || UNSIZED_TERMINAL.columns,
				})
			: undefined,
		screen:
			isatty(STDIN_FD) && isatty(STDOUT_FD)
				? fullScreen({
						stdin: process.stdin,
						write: (text) => emit(STDOUT_FD, text),
						process,
						stderr: (line) => emit(STDERR_FD, `${line}\n`),
					})
				: undefined,
		startPager,
		selfCommand: selfCommandOf(),
	}),
);
