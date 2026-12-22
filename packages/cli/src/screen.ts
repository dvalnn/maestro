import { constants } from "node:os";
import { messageOf } from "@maestro/ir";
import type { Screen } from "./command";
import { EXIT, SIGNAL_EXIT_BASE } from "./output";

export type Tty = {
	stdin: {
		setRawMode(raw: boolean): unknown;
		on(event: "data", listener: (chunk: Buffer) => void): unknown;
		off(event: "data", listener: (chunk: Buffer) => void): unknown;
		resume(): unknown;
		pause(): unknown;
	};
	write(text: string): void;
	process: {
		pid: number;
		on(event: string, listener: (error: Error) => void): unknown;
		off(event: string, listener: (error: Error) => void): unknown;
		kill(pid: number, signal: string): unknown;
		exit(code: number): void;
	};
	stderr(line: string): void;
};

const ESC = "\u001b";
// The alternate screen with the cursor hidden.
const TAKE_SCREEN = `${ESC}[?1049h${ESC}[?25l`;
const GIVE_SCREEN = `${ESC}[?25h${ESC}[?1049l`;
const HOME = `${ESC}[H`;
const ERASE_LINE = `${ESC}[K`;
const ERASE_BELOW = `${ESC}[J`;
// Raw mode delivers Ctrl-Z as input instead of a stop.
const SUSPEND_KEY = "\u001a";
const ENDING = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

function quietly(step: () => unknown): void {
	try {
		step();
	} catch {
		// The terminal may be gone, after a hang-up: giving it back must not stop the process ending.
	}
}

export function fullScreen({ stdin, write, process, stderr }: Tty): Screen {
	let onKey: ((chunk: string) => void) | undefined;
	let taken = false;
	const redraw = () => onKey?.("");
	const give = () => {
		if (!taken) return;
		quietly(() => stdin.setRawMode(false));
		quietly(() => stdin.off("data", input));
		quietly(() => stdin.pause());
		quietly(() => write(GIVE_SCREEN));
		taken = false;
	};
	const suspend = () => {
		give();
		process.kill(process.pid, "SIGSTOP");
	};
	function input(chunk: Buffer) {
		const text = chunk.toString("utf8");
		if (text.includes(SUSPEND_KEY)) suspend();
		else onKey?.(text);
	}
	const take = () => {
		if (taken) return;
		taken = true;
		try {
			write(TAKE_SCREEN);
			stdin.setRawMode(true);
			stdin.on("data", input);
			stdin.resume();
		} catch (error) {
			give();
			throw error;
		}
	};
	const resumed = () => {
		// A hang-up sends `SIGCONT` too, to a terminal that is gone: only a stopped screen redraws.
		if (taken) return;
		take();
		redraw();
	};
	const crashed = (error: Error) => {
		leave();
		stderr(messageOf(error));
		process.exit(EXIT.failed);
	};
	const handlers: [event: string, listener: (error: Error) => void][] = [
		...ENDING.map((signal): [string, () => void] => [
			signal,
			() => {
				leave();
				process.exit(SIGNAL_EXIT_BASE + constants.signals[signal]);
			},
		]),
		["SIGTSTP", suspend],
		["SIGCONT", resumed],
		["SIGWINCH", redraw],
		["uncaughtException", crashed],
		["exit", leave],
	];
	function leave() {
		give();
		onKey = undefined;
		for (const [event, listener] of handlers) process.off(event, listener);
	}
	return {
		enter(keys) {
			onKey = keys;
			for (const [event, listener] of handlers) process.on(event, listener);
			take();
		},
		draw(lines) {
			if (!taken) return;
			const body = lines.map((l) => `${l}${ERASE_LINE}`).join("\r\n");
			write(`${HOME}${body}${ERASE_BELOW}`);
		},
		leave,
	};
}
