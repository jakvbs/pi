import { type ProcessTreeMetrics, sampleProcessTree } from "../utils/process-tree.ts";
import { killProcessTree } from "../utils/shell.ts";
import type { OutputAccumulator } from "./tools/output-accumulator.ts";
import { formatSize, truncateTail } from "./tools/truncate.ts";

export type BackgroundTaskStatus = "running" | "completed" | "failed" | "killed";

export interface BackgroundTaskSnapshot {
	id: string;
	command: string;
	cwd: string;
	/** The shell's pid, when the shell operations reported it. */
	pid?: number;
	/** Epoch milliseconds. */
	startedAt: number;
	/** Epoch milliseconds of the latest output, or of the start while there was none. */
	lastOutputAt: number;
	status: BackgroundTaskStatus;
	/** Set once the task ended; `null` when it ended without an exit code. */
	exitCode?: number | null;
	/** Set once the task ended. */
	wallTimeSeconds?: number;
	/** Why the task ended, when its exit code does not tell, such as the total time limit. */
	note?: string;
	/** The end of the output, within {@link BACKGROUND_TASK_TAIL_MAX_BYTES}. */
	outputTail: string;
	/** File with the whole output, when it outgrew the shell tool's output limit. */
	fullOutputPath?: string;
	/** The process tree's resource use, sampled for running tasks with a known pid. */
	metrics?: ProcessTreeMetrics;
}

/** How the command of a background task settled. */
export type BackgroundTaskCompletion =
	| { kind: "exited"; exitCode: number | null }
	| { kind: "timedOut"; note: string }
	| { kind: "aborted" }
	| { kind: "error"; message: string };

/** Who asked {@link BackgroundTaskManager.stop} to end a task: the agent (its `background_task` tool) or the user (a host's Stop). */
export type BackgroundTaskStopper = "agent" | "user";

/**
 * `exited`: the task ended by itself or at its time limit; `stopped`: through {@link BackgroundTaskManager.stop}
 * by the agent; `user_stopped`: through it by the user; `disposed`: the session closed.
 */
export type BackgroundTaskEndCause = "exited" | "stopped" | "user_stopped" | "disposed";

export type BackgroundTaskEvent =
	| { kind: "started"; task: BackgroundTaskSnapshot }
	| { kind: "finished"; task: BackgroundTaskSnapshot; cause: BackgroundTaskEndCause };

export type BackgroundTaskListener = (event: BackgroundTaskEvent) => void;

/** An already running command handed to the manager. */
export interface BackgroundTaskRegistration {
	command: string;
	cwd: string;
	pid?: number;
	/** Epoch milliseconds. */
	startedAt: number;
	/** Epoch milliseconds. */
	lastOutputAt: number;
	/** The command's output so far. The manager appends what follows and closes it. */
	output: OutputAccumulator;
	/** Stops the command. The shell operations kill its process tree. */
	abort: () => void;
	completion: Promise<BackgroundTaskCompletion>;
}

export interface BackgroundTaskHandle {
	readonly id: string;
	/** Output the command writes after registration. Ignored once the task ended. */
	append(data: Buffer): void;
	/** The shell's pid, when it became known after registration. */
	setPid(pid: number): void;
}

export const BACKGROUND_TASK_TAIL_MAX_BYTES = 4 * 1024;
const TAIL_MAX_LINES = 60;
/** How long `stop()` waits for the killed command to settle before it reports the task killed anyway. */
const STOP_SETTLE_MS = 5000;
const MAX_FINISHED_TASKS = 20;

interface TaskRecord {
	id: string;
	command: string;
	cwd: string;
	pid: number | undefined;
	startedAt: number;
	lastOutputAt: number;
	output: OutputAccumulator;
	abort: () => void;
	status: BackgroundTaskStatus;
	/** Set by the first `stop()` call; later calls wait for the same end. */
	stoppedBy: BackgroundTaskStopper | undefined;
	exitCode?: number | null;
	wallTimeSeconds?: number;
	note?: string;
	outputTail: string;
	fullOutputPath?: string;
	/** Resolves once the task ended and its snapshot is final. */
	ended: Promise<void>;
	resolveEnded: () => void;
}

/**
 * Commands of one session that run on in the background. Tasks end by themselves, through `stop()`,
 * or through `dispose()`, which kills every running one so a closed session leaves no processes.
 */
export class BackgroundTaskManager {
	private readonly tasks = new Map<string, TaskRecord>();
	private readonly listeners = new Set<BackgroundTaskListener>();
	private nextId = 1;
	private disposed = false;

	/** Take over an already running command. */
	register(registration: BackgroundTaskRegistration): BackgroundTaskHandle {
		let resolveEnded = () => {};
		const ended = new Promise<void>((resolve) => {
			resolveEnded = resolve;
		});
		const record: TaskRecord = {
			id: `bg-${this.nextId++}`,
			command: registration.command,
			cwd: registration.cwd,
			pid: registration.pid,
			startedAt: registration.startedAt,
			lastOutputAt: registration.lastOutputAt,
			output: registration.output,
			abort: registration.abort,
			status: "running",
			stoppedBy: undefined,
			outputTail: "",
			ended,
			resolveEnded,
		};
		this.tasks.set(record.id, record);
		this.refreshTail(record);
		if (this.disposed) {
			// A command detached while the session closes still must not outlive it.
			this.kill(record);
			void this.finalize(record, { status: "killed", exitCode: null }, "disposed");
		} else {
			registration.completion.then(
				(completion) => this.handleCompletion(record, completion),
				(error: unknown) =>
					this.handleCompletion(record, {
						kind: "error",
						message: error instanceof Error ? error.message : String(error),
					}),
			);
			this.emit({ kind: "started", task: this.snapshotOf(record) });
		}
		return {
			id: record.id,
			append: (data) => {
				if (record.status !== "running") return;
				record.lastOutputAt = Date.now();
				record.output.append(data);
			},
			setPid: (pid) => {
				record.pid = pid;
			},
		};
	}

	/** Snapshots of all tasks, oldest first, with fresh metrics for the running ones. */
	async list(): Promise<BackgroundTaskSnapshot[]> {
		return Promise.all([...this.tasks.values()].map((record) => this.sample(record)));
	}

	async get(id: string): Promise<BackgroundTaskSnapshot | undefined> {
		const record = this.tasks.get(id);
		return record ? this.sample(record) : undefined;
	}

	/** Whether any task is still running. */
	hasRunning(): boolean {
		for (const record of this.tasks.values()) if (record.status === "running") return true;
		return false;
	}

	/**
	 * Kill a running task's process tree and return its final snapshot. Ended tasks are returned as they are.
	 * `by` (default `agent`) sets the `finished` event's cause: `stopped` or `user_stopped`. A call while
	 * an earlier one is still stopping the task waits for that end and keeps its cause.
	 */
	async stop(id: string, options?: { by?: BackgroundTaskStopper }): Promise<BackgroundTaskSnapshot | undefined> {
		const record = this.tasks.get(id);
		if (!record) return undefined;
		if (record.status === "running" && record.stoppedBy === undefined) {
			record.stoppedBy = options?.by ?? "agent";
			this.kill(record);
			let settleTimer: NodeJS.Timeout | undefined;
			const settled = await Promise.race([
				record.ended.then(() => true),
				new Promise<false>((resolve) => {
					settleTimer = setTimeout(() => resolve(false), STOP_SETTLE_MS);
				}),
			]);
			clearTimeout(settleTimer);
			if (!settled) await this.finalize(record, { status: "killed", exitCode: null }, endCause(record));
		}
		await record.ended;
		return this.snapshotOf(record);
	}

	subscribe(listener: BackgroundTaskListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** Kill every running task. Later registrations are killed at once. */
	dispose(): void {
		this.disposed = true;
		for (const record of this.tasks.values()) {
			if (record.status !== "running") continue;
			this.kill(record);
			void this.finalize(record, { status: "killed", exitCode: null }, "disposed");
		}
	}

	private kill(record: TaskRecord): void {
		try {
			record.abort();
		} catch {
			// The process tree is killed below as well.
		}
		if (record.pid !== undefined) killProcessTree(record.pid);
	}

	private handleCompletion(record: TaskRecord, completion: BackgroundTaskCompletion): void {
		if (record.status !== "running") return;
		const cause = endCause(record);
		switch (completion.kind) {
			case "exited":
				void this.finalize(
					record,
					{
						status:
							record.stoppedBy !== undefined ? "killed" : completion.exitCode === 0 ? "completed" : "failed",
						exitCode: completion.exitCode,
					},
					cause,
				);
				return;
			case "timedOut":
				void this.finalize(record, { status: "failed", exitCode: null, note: completion.note }, cause);
				return;
			case "aborted":
				void this.finalize(record, { status: "killed", exitCode: null }, cause);
				return;
			case "error":
				void this.finalize(record, { status: "failed", exitCode: null, note: completion.message }, cause);
				return;
		}
	}

	/** End the task: set its final state at once, then close its output and emit `finished`. */
	private finalize(
		record: TaskRecord,
		end: { status: Exclude<BackgroundTaskStatus, "running">; exitCode: number | null; note?: string },
		cause: BackgroundTaskEndCause,
	): Promise<void> {
		if (record.status !== "running") return record.ended;
		record.status = end.status;
		record.exitCode = end.exitCode;
		record.note = end.note;
		record.wallTimeSeconds = Math.round((Date.now() - record.startedAt) / 100) / 10;
		void record.output.close().then(() => {
			this.refreshTail(record);
			this.pruneFinished();
			record.resolveEnded();
			this.emit({ kind: "finished", task: this.snapshotOf(record), cause });
		});
		return record.ended;
	}

	private refreshTail(record: TaskRecord): void {
		const snapshot = record.output.snapshot({ persistIfTruncated: true });
		const tail = truncateTail(snapshot.content, {
			maxBytes: BACKGROUND_TASK_TAIL_MAX_BYTES,
			maxLines: TAIL_MAX_LINES,
		});
		const omitted = tail.truncated || snapshot.truncation.truncated;
		record.outputTail = omitted ? `[... earlier output omitted ...]\n${tail.content}` : tail.content;
		const file = snapshot.fullOutputFile;
		if (file?.kind === "saved") record.fullOutputPath = file.path;
	}

	private async sample(record: TaskRecord): Promise<BackgroundTaskSnapshot> {
		if (record.status !== "running") {
			await record.ended;
			return this.snapshotOf(record);
		}
		this.refreshTail(record);
		const metrics = record.pid !== undefined ? await sampleProcessTree(record.pid) : undefined;
		return this.snapshotOf(record, metrics);
	}

	private snapshotOf(record: TaskRecord, metrics?: ProcessTreeMetrics): BackgroundTaskSnapshot {
		return {
			id: record.id,
			command: record.command,
			cwd: record.cwd,
			...(record.pid !== undefined ? { pid: record.pid } : {}),
			startedAt: record.startedAt,
			lastOutputAt: record.lastOutputAt,
			status: record.status,
			...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
			...(record.wallTimeSeconds !== undefined ? { wallTimeSeconds: record.wallTimeSeconds } : {}),
			...(record.note !== undefined ? { note: record.note } : {}),
			outputTail: record.outputTail,
			...(record.fullOutputPath !== undefined ? { fullOutputPath: record.fullOutputPath } : {}),
			...(metrics ? { metrics } : {}),
		};
	}

	private pruneFinished(): void {
		const finished = [...this.tasks.values()].filter((record) => record.status !== "running");
		for (const record of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_TASKS))) {
			this.tasks.delete(record.id);
		}
	}

	private emit(event: BackgroundTaskEvent): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch {
				// One listener's failure must not keep the event from the others.
			}
		}
	}
}

function endCause(record: TaskRecord): BackgroundTaskEndCause {
	switch (record.stoppedBy) {
		case undefined:
			return "exited";
		case "agent":
			return "stopped";
		case "user":
			return "user_stopped";
	}
}

/** `12.3s`, `3m 12s`, `1h 4m`. */
export function formatDuration(seconds: number): string {
	if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`;
	const totalSeconds = Math.floor(seconds);
	if (totalSeconds < 3600) return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
	return `${Math.floor(totalSeconds / 3600)}h ${Math.floor((totalSeconds % 3600) / 60)}m`;
}

/** One line with the process tree's resource use. */
export function formatProcessTreeMetrics(metrics: ProcessTreeMetrics): string {
	const processes = `${metrics.processCount} ${metrics.processCount === 1 ? "process" : "processes"}`;
	const top = metrics.topCommand ? `, busiest: ${metrics.topCommand}` : "";
	return `${processes}, CPU ${metrics.cpuPercent}%, memory ${formatSize(metrics.rssBytes)}${top}`;
}

/** A task's state, resource use and output tail, as the model reads it. */
export function formatBackgroundTask(task: BackgroundTaskSnapshot, now: number = Date.now()): string {
	const lines: string[] = [];
	if (task.status === "running") {
		const elapsed = formatDuration((now - task.startedAt) / 1000);
		const silent = formatDuration(Math.max(0, now - task.lastOutputAt) / 1000);
		lines.push(
			`${task.id}: running for ${elapsed}, last output ${silent} ago${task.pid ? ` (pid ${task.pid})` : ""}`,
		);
	} else {
		const exit = task.exitCode === undefined || task.exitCode === null ? "" : ` with exit code ${task.exitCode}`;
		const after = task.wallTimeSeconds === undefined ? "" : ` after ${formatDuration(task.wallTimeSeconds)}`;
		lines.push(`${task.id}: ${task.status}${exit}${after}`);
	}
	if (task.note) lines.push(task.note);
	lines.push(`Command: ${task.command}`);
	lines.push(`Directory: ${task.cwd}`);
	if (task.metrics) lines.push(`Resources: ${formatProcessTreeMetrics(task.metrics)}`);
	lines.push(
		task.outputTail.trim()
			? `Output (end):\n${task.outputTail.replace(/\n$/, "")}`
			: `Output: (none${task.status === "running" ? " yet" : ""})`,
	);
	if (task.fullOutputPath) lines.push(`Full output: ${task.fullOutputPath}`);
	return lines.join("\n");
}
