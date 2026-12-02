import { execFile } from "node:child_process";
import { basename } from "node:path";

/** Resource use of a process and everything it started, summed over the tree. */
export interface ProcessTreeMetrics {
	processCount: number;
	/** Sum of the processes' `%cpu`; above 100 when several cores are busy. */
	cpuPercent: number;
	/** Sum of the processes' resident set sizes. Shared pages count once per process. */
	rssBytes: number;
	/** Name of the busiest process that is not a shell, else of the busiest process. */
	topCommand?: string;
}

/** One row of `ps -axo pid=,ppid=,pgid=,%cpu=,rss=,comm=`. */
export interface ProcessTableRow {
	pid: number;
	ppid: number;
	pgid: number;
	cpuPercent: number;
	rssKib: number;
	command: string;
}

const PS_ARGS = ["-axo", "pid=,ppid=,pgid=,%cpu=,rss=,comm="];
const PS_TIMEOUT_MS = 2000;
const PS_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const SHELL_NAMES = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "fish", "tcsh", "csh", "ash", "busybox"]);
const ROW_PATTERN = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.,]+)\s+(\d+)\s+(.*)$/;

/** Parse `ps -axo pid=,ppid=,pgid=,%cpu=,rss=,comm=` output. Lines that do not match are skipped. */
export function parseProcessTable(output: string): ProcessTableRow[] {
	const rows: ProcessTableRow[] = [];
	for (const line of output.split("\n")) {
		const match = ROW_PATTERN.exec(line);
		if (!match) continue;
		rows.push({
			pid: Number(match[1]),
			ppid: Number(match[2]),
			pgid: Number(match[3]),
			// Some locales print the decimal separator as a comma.
			cpuPercent: Number(match[4].replace(",", ".")) || 0,
			rssKib: Number(match[5]),
			command: match[6].trim(),
		});
	}
	return rows;
}

/**
 * Sum the process tree rooted at `rootPid`: the members of its process group (the shell tools start
 * commands as group leaders, so this includes descendants whose parent already exited) and every
 * descendant reachable through parent pids. Returns `undefined` when no such process is in `rows`.
 */
export function summarizeProcessTree(
	rows: readonly ProcessTableRow[],
	rootPid: number,
): ProcessTreeMetrics | undefined {
	const childrenByParent = new Map<number, ProcessTableRow[]>();
	for (const row of rows) {
		const siblings = childrenByParent.get(row.ppid);
		if (siblings) siblings.push(row);
		else childrenByParent.set(row.ppid, [row]);
	}
	const members = new Map<number, ProcessTableRow>();
	const pending: ProcessTableRow[] = rows.filter((row) => row.pid === rootPid || row.pgid === rootPid);
	for (let row = pending.pop(); row; row = pending.pop()) {
		if (members.has(row.pid)) continue;
		members.set(row.pid, row);
		for (const child of childrenByParent.get(row.pid) ?? []) pending.push(child);
	}
	if (members.size === 0) return undefined;

	let cpuPercent = 0;
	let rssKib = 0;
	let busiest: ProcessTableRow | undefined;
	let busiestNonShell: ProcessTableRow | undefined;
	for (const row of members.values()) {
		cpuPercent += row.cpuPercent;
		rssKib += row.rssKib;
		if (!busiest || row.cpuPercent > busiest.cpuPercent) busiest = row;
		if (!isShell(row.command) && (!busiestNonShell || row.cpuPercent > busiestNonShell.cpuPercent)) {
			busiestNonShell = row;
		}
	}
	const top = busiestNonShell ?? busiest;
	return {
		processCount: members.size,
		cpuPercent: Math.round(cpuPercent * 10) / 10,
		rssBytes: rssKib * 1024,
		...(top ? { topCommand: commandName(top.command) } : {}),
	};
}

/** macOS prints the executable's path, Linux its name; login shells start with `-`. */
function commandName(command: string): string {
	return basename(command.replace(/^-/, ""));
}

function isShell(command: string): boolean {
	return SHELL_NAMES.has(commandName(command));
}

/**
 * Sample the process tree rooted at `rootPid` with `ps`. Returns `undefined` on Windows, when `ps`
 * fails, and when the tree has exited.
 */
export function sampleProcessTree(rootPid: number): Promise<ProcessTreeMetrics | undefined> {
	if (process.platform === "win32") return Promise.resolve(undefined);
	return new Promise((resolve) => {
		execFile(
			"ps",
			PS_ARGS,
			{ encoding: "utf-8", timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER_BYTES, windowsHide: true },
			(error, stdout) => {
				if (error) {
					resolve(undefined);
					return;
				}
				resolve(summarizeProcessTree(parseProcessTable(stdout), rootPid));
			},
		);
	});
}
