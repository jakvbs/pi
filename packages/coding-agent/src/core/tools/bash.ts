import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { spawn } from "child_process";
import { type Static, Type } from "typebox";
import { waitForChildProcess } from "../../utils/child-process.ts";
import {
	getShellConfig,
	getShellEnv,
	killProcessTree,
	SHELL_COMMAND_ENV_VAR,
	type ShellConfig,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";
import {
	type BackgroundTaskCompletion,
	type BackgroundTaskHandle,
	type BackgroundTaskManager,
	formatBackgroundTask,
	formatDuration,
} from "../background-tasks.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { OutputAccumulator, type OutputSnapshot } from "./output-accumulator.ts";
import { limitOutput, toolOutputBudgetBytes } from "./output-limit.ts";
import { BASH_UPDATE_THROTTLE_MS, createShellRenderers } from "./renderers/bash.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import type { TruncationResult } from "./truncate.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
/** Output limit of `structuredContent.output`, which programmatic callers such as codemode scripts receive. */
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;

const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
/** How long `background: true` waits for the shell's pid before it detaches the command without it. */
const BACKGROUND_SPAWN_WAIT_MS = 1000;
/**
 * Seconds without stdout/stderr output after which a command run without `timeout` is stopped, or
 * moved to the background when the tool has a {@link BackgroundTaskManager}.
 */
export const DEFAULT_SHELL_IDLE_TIMEOUT_SECONDS = 180;
/** Seconds after which a command run without `timeout` is stopped even while it keeps writing output. */
export const DEFAULT_SHELL_TIMEOUT_SECONDS = 1800;

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}

	const timeoutMs = timeout * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	return timeoutMs;
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(
		Type.Number({
			description:
				"Timeout in seconds (optional). Without it, the command is stopped after a period without output or a long total run time; set it for commands that legitimately run long without output.",
		}),
	),
	background: Type.Optional(
		Type.Boolean({
			description:
				"Run the command in the background and return at once with a task id, for servers, watchers and long builds. A message reports when it exits.",
		}),
	),
});

export const bashToolSystemPromptContribution = {
	snippet: "Execute bash commands (ls, grep, find, etc.)",
	guidelines: ["You can inspect PI_* environment variables for current model and session details."],
} as const;

export type BashToolInput = Static<typeof bashSchema>;

/**
 * Result for programmatic callers such as codemode scripts. A non-zero exit code is an error result for the model, but scripts still resolve to this value.
 * `output` is not limited like the model-facing output: callers decide how much of it reaches the model.
 */
const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(
		Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" }),
	),
	exit_code: Type.Optional(Type.Number({ description: "Absent when the command moved to the background" })),
	wall_time_seconds: Type.Number(),
	background_task_id: Type.Optional(
		Type.String({ description: "Set when the command moved to the background and is still running" }),
	),
});

export type BashToolOutput = Static<typeof bashOutputSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file, when it could not. */
	fullOutputError?: string;
	/** Set when the command moved to the background. */
	backgroundTaskId?: string;
}

/**
 * Pluggable operations for the bash tool.
 * Override these to delegate command execution to remote systems (for example SSH).
 */
export interface BashOperations {
	/**
	 * Execute a command and stream output.
	 * @param command The command to execute
	 * @param cwd Working directory
	 * @param options Execution options
	 * @returns Promise resolving to the exit code. Report signal terminations as 128 + signal number;
	 * a null exit code is treated as a failed command.
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
			/** Called with the local shell's pid once it started. Backends without a local process skip it. */
			onSpawn?: (pid: number) => void;
		},
	) => Promise<{ exitCode: number | null }>;
}

/**
 * Timeout of the local shell backend. Its message keeps the `timeout:<seconds>` form custom operations throw.
 * `shellExit` is set when the shell itself exited before the deadline, so the tool was only still waiting
 * because background processes kept writing to the inherited stdout/stderr pipes (#11613).
 */
class ShellTimeoutError extends Error {
	readonly shellExit: { exitCode: number; afterSeconds: number } | undefined;

	constructor(timeout: number | undefined, shellExit: { exitCode: number; afterSeconds: number } | undefined) {
		super(`timeout:${timeout}`);
		this.shellExit = shellExit;
	}
}

/** Shared process execution used by the built-in shell tools. */
export function createLocalShellOperations(shellName: string, resolveShellConfig: () => ShellConfig): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env, onSpawn }) => {
			const timeoutMs = resolveTimeoutMs(timeout);
			if (signal?.aborted) {
				throw new Error("aborted");
			}
			const shellConfig = resolveShellConfig();
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute ${shellName} commands.`);
			}

			const transport = shellConfig.commandTransport ?? "argv";
			const commandFromStdin = transport === "stdin";
			const shellEnv = env ?? getShellEnv();
			const child = spawn(
				shellConfig.shell,
				transport === "argv" ? [...shellConfig.args, command] : shellConfig.args,
				{
					cwd,
					detached: process.platform !== "win32",
					env: transport === "env" ? { ...shellEnv, [SHELL_COMMAND_ENV_VAR]: command } : shellEnv,
					stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
					windowsHide: true,
				},
			);
			if (commandFromStdin) {
				child.stdin?.on("error", () => {});
				child.stdin?.end(command);
			}
			if (child.pid) {
				trackDetachedChildPid(child.pid);
				onSpawn?.(child.pid);
			}
			const startedAt = performance.now();
			let shellExitedAfterMs: number | undefined;
			child.once("exit", () => {
				shellExitedAfterMs = performance.now() - startedAt;
			});
			let timedOut = false;
			let exitedBeforeDeadlineAfterMs: number | undefined;
			let timeoutHandle: NodeJS.Timeout | undefined;
			const onAbort = () => {
				if (child.pid) killProcessTree(child.pid);
			};

			try {
				// Set timeout if provided.
				if (timeoutMs !== undefined) {
					timeoutHandle = setTimeout(() => {
						timedOut = true;
						exitedBeforeDeadlineAfterMs = shellExitedAfterMs;
						// Also when the shell already exited: on Unix the group kill still reaches background
						// processes holding the pipes. Windows cannot find them once the shell pid is gone.
						if (child.pid) killProcessTree(child.pid);
					}, timeoutMs);
				}
				// Stream stdout and stderr.
				child.stdout?.on("data", onData);
				child.stderr?.on("data", onData);
				// Handle abort signal by killing the entire process tree.
				if (signal) {
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}
				// Handle shell spawn errors and wait for the process to terminate without hanging
				// on inherited stdio handles held by detached descendants.
				const exitCode = await waitForChildProcess(child);
				if (signal?.aborted) {
					throw new Error("aborted");
				}
				// A signal-killed shell has no exit code. Use the standard shell convention so
				// callers do not mistake the termination for a successful command.
				const signalCode = child.signalCode;
				const resolvedExitCode = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
				if (timedOut) {
					throw new ShellTimeoutError(
						timeout,
						exitedBeforeDeadlineAfterMs !== undefined
							? { exitCode: resolvedExitCode, afterSeconds: Math.round(exitedBeforeDeadlineAfterMs / 100) / 10 }
							: undefined,
					);
				}
				return { exitCode: resolvedExitCode };
			} finally {
				if (child.pid) untrackDetachedChildPid(child.pid);
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (signal) signal.removeEventListener("abort", onAbort);
			}
		},
	};
}

/**
 * Create bash operations using pi's built-in local shell execution backend.
 *
 * This is useful for extensions that intercept user_bash and still want pi's
 * standard local shell behavior while wrapping or rewriting commands.
 */
export function createLocalBashOperations(options?: { shellPath?: string }): BashOperations {
	return createLocalShellOperations("bash", () => getShellConfig(options?.shellPath));
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook: BashSpawnHook | undefined,
	exposeSessionEnvironment: boolean,
	ctx: ExtensionContext | undefined,
): BashSpawnContext {
	const env = { ...getShellEnv() };
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	if (exposeSessionEnvironment && ctx) {
		const model = ctx.model;
		env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (model) {
			env.PI_PROVIDER = model.provider;
			env.PI_MODEL = model.id;
		}
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	}
	const baseContext: BashSpawnContext = { command, cwd, env };
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Expose current Pi session metadata as PI_* environment variables. Default: true */
	exposeSessionEnvironment?: boolean;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
	/** Estimated tokens of output one call returns. Default: the `toolOutputMaxTokens` default. */
	maxOutputTokens?: number;
	/**
	 * Seconds without output after which a call without `timeout` is stopped, or moved to
	 * `backgroundTasks` when set. Default: {@link DEFAULT_SHELL_IDLE_TIMEOUT_SECONDS}. An explicit
	 * `timeout` disables it.
	 */
	idleTimeout?: number;
	/**
	 * Total seconds after which a call without `timeout` is stopped, even while it writes output or
	 * runs in the background. Default: {@link DEFAULT_SHELL_TIMEOUT_SECONDS}. An explicit `timeout`
	 * replaces it.
	 */
	defaultTimeout?: number;
	/**
	 * Takes over commands that go quiet for `idleTimeout` seconds and calls with `background: true`.
	 * Without it, quiet commands are stopped and `background: true` is rejected.
	 */
	backgroundTasks?: BackgroundTaskManager;
}

export type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

export interface ShellToolConfig {
	name: string;
	label: string;
	shellName: string;
	prompt: string;
	promptSnippet: string;
	promptGuidelines?: readonly string[];
	tempFilePrefix: string;
}

/** How the command started by the shell operations settled. */
type ExecutionResult = { kind: "exited"; exitCode: number | null } | { kind: "failed"; error: unknown };

/** What the tool call waits for: the command settling, or the command moving to the background. */
type ExecutionOutcome = ExecutionResult | { kind: "detach"; manager: BackgroundTaskManager };

function toBackgroundCompletion(result: ExecutionResult, explicitTimeout: boolean): BackgroundTaskCompletion {
	if (result.kind === "exited") return { kind: "exited", exitCode: result.exitCode };
	const error = result.error;
	if (error instanceof Error && error.message === "aborted") return { kind: "aborted" };
	if (error instanceof Error && error.message.startsWith("timeout:")) {
		const limit = explicitTimeout ? "its timeout" : "the total limit for commands without a timeout";
		return { kind: "timedOut", note: `Stopped after ${error.message.split(":")[1]} seconds (${limit}).` };
	}
	return { kind: "error", message: error instanceof Error ? error.message : String(error) };
}

export function createShellToolDefinition(
	cwd: string,
	config: ShellToolConfig,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	const ops = options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath });
	const commandPrefix = options?.commandPrefix;
	const exposeSessionEnvironment = options?.exposeSessionEnvironment ?? true;
	const spawnHook = options?.spawnHook;
	const idleTimeout = options?.idleTimeout ?? DEFAULT_SHELL_IDLE_TIMEOUT_SECONDS;
	const defaultTimeout = options?.defaultTimeout ?? DEFAULT_SHELL_TIMEOUT_SECONDS;
	const backgroundTasks = options?.backgroundTasks;
	// The status line, such as the exit code, follows the limited output.
	const maxBytes = toolOutputBudgetBytes(options?.maxOutputTokens);
	const limits = backgroundTasks
		? `Without one, a command that writes no output for ${idleTimeout} seconds moves to the background and keeps running, up to ${defaultTimeout} seconds in total. Set background to start servers, watchers and long builds in the background at once. A message reports when a background command exits, so never poll or sleep for it; inspect or stop it with background_task.`
		: `Without one, the command is stopped after ${idleTimeout} seconds without output or ${defaultTimeout} seconds in total; give a timeout for commands that legitimately run longer without output.`;
	return {
		name: config.name,
		label: config.label,
		description: `Execute a ${config.shellName} command in the current working directory. Returns stdout and stderr. Output is truncated to its first ${Math.floor(maxBytes / 1024)}KB; the full output is then saved to a temp file you can read or grep. Optionally provide a timeout in seconds. ${limits}`,
		promptSnippet: config.promptSnippet,
		promptGuidelines: exposeSessionEnvironment && config.promptGuidelines ? [...config.promptGuidelines] : undefined,
		parameters: bashSchema,
		outputSchema: bashOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		fileWrites: "any",
		async execute(
			_toolCallId,
			{ command, timeout, background }: { command: string; timeout?: number; background?: boolean },
			signal?: AbortSignal,
			onUpdate?,
			ctx?: ExtensionContext,
		) {
			if (background && !backgroundTasks) {
				throw new Error(`Background execution is not available for this ${config.shellName} tool.`);
			}
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			const spawnContext = resolveSpawnContext(
				resolvedCommand,
				ctx?.cwd || cwd,
				spawnHook,
				exposeSessionEnvironment,
				ctx,
			);
			const output = new OutputAccumulator({ tempFilePrefix: config.tempFilePrefix, maxBytes });
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						...outputFileDetails(snapshot),
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			// The operations get this controller instead of the caller's signal, so a command moved to the
			// background outlives the tool call. Until then, a caller abort is forwarded. Aborting it ends the
			// command: the operations kill the process tree.
			const controller = new AbortController();
			const forwardAbort = () => controller.abort();
			const explicitTimeout = timeout !== undefined;
			// Set only when a manager can take the command over.
			let requestDetach: (() => void) | undefined;
			const detachRequested = new Promise<ExecutionOutcome>((resolve) => {
				if (backgroundTasks) requestDetach = () => resolve({ kind: "detach", manager: backgroundTasks });
			});
			// Without an explicit timeout, a command that writes nothing for `idleTimeout` seconds moves to the
			// background, or is stopped when there is no manager to take it over.
			let idleTimedOut = false;
			let idleTimer: NodeJS.Timeout | undefined;
			let lastOutputAt = performance.now();
			const idleTimeoutMs = idleTimeout * 1000;
			// Re-armed for the remaining silence instead of reset on every chunk, so chatty output costs no timer churn.
			const armIdleTimer = (delayMs: number) => {
				idleTimer = setTimeout(() => {
					const silentMs = performance.now() - lastOutputAt;
					if (silentMs < idleTimeoutMs) {
						armIdleTimer(idleTimeoutMs - silentMs);
						return;
					}
					if (requestDetach) {
						requestDetach();
						return;
					}
					idleTimedOut = true;
					controller.abort();
				}, delayMs);
			};

			let pid: number | undefined;
			let task: BackgroundTaskHandle | undefined;
			let resolveSpawned = () => {};
			const spawned = new Promise<void>((resolve) => {
				resolveSpawned = resolve;
			});
			const handleSpawn = (spawnedPid: number) => {
				pid = spawnedPid;
				task?.setPid(spawnedPid);
				resolveSpawned();
			};
			let spawnWaitTimer: NodeJS.Timeout | undefined;

			const handleData = (data: Buffer) => {
				lastOutputAt = performance.now();
				// Once in the background, the task owns the output.
				if (task) {
					task.append(data);
					return;
				}
				if (!acceptingOutput) return;
				output.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				clearUpdateTimer();
				const snapshot = await output.close();
				emitOutputUpdate();
				return snapshot;
			};

			/**
			 * The output's start and a notice, within `maxBytes`. The notice names the file the accumulator saved
			 * longer output to, or says why it could not be saved.
			 */
			const formatOutput = (snapshot: OutputSnapshot, emptyText = "(no output)") => {
				const head = output.head();
				const file = snapshot.fullOutputFile;
				const limited = limitOutput(head, maxBytes, {
					path: file?.kind === "saved" ? file.path : "",
					saveError: file?.kind === "failed" ? file.error : undefined,
					firstLine: 1,
					totalLines: head.totalLines,
				});
				const details: BashToolDetails | undefined = limited.truncation.truncated
					? { truncation: limited.truncation, ...outputFileDetails(snapshot) }
					: undefined;
				return { text: limited.text || emptyText, details };
			};

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
			const idleTimeoutStatus = `Command produced no output for ${idleTimeout} seconds and was stopped (the idle limit for commands without a timeout). If it legitimately runs longer without output, rerun it with an explicit timeout in seconds.`;
			const startedAt = performance.now();
			const startedAtEpoch = Date.now();

			/** Hand the running command to the manager and report it as a background task. */
			const detach = async (manager: BackgroundTaskManager, settled: Promise<ExecutionResult>) => {
				signal?.removeEventListener("abort", forwardAbort);
				clearUpdateTimer();
				const silentMs = performance.now() - lastOutputAt;
				const current = output.snapshot({ persistIfTruncated: true });
				task = manager.register({
					command,
					cwd: spawnContext.cwd,
					pid,
					startedAt: startedAtEpoch,
					lastOutputAt: Date.now() - silentMs,
					output,
					abort: () => controller.abort(),
					completion: settled.then((result) => toBackgroundCompletion(result, explicitTimeout)),
				});
				const snapshot = await manager.get(task.id);
				const reason = background
					? `Started in the background as ${task.id}.`
					: `No output for ${formatDuration(silentMs / 1000)}, so the command moved to the background as ${task.id} and keeps running.`;
				const followUp = `A message reports when ${task.id} exits, so do not poll or sleep for it. Inspect or stop it with background_task (task_id "${task.id}").`;
				const text = [reason, ...(snapshot ? [formatBackgroundTask(snapshot)] : []), followUp].join("\n\n");
				const structuredContent: BashToolOutput = {
					output: current.content,
					truncated: current.truncation.truncated,
					...(current.fullOutputFile?.kind === "saved" ? { full_output_path: current.fullOutputFile.path } : {}),
					...(current.fullOutputFile?.kind === "failed"
						? { full_output_error: current.fullOutputFile.error }
						: {}),
					wall_time_seconds: Math.round((performance.now() - startedAt) / 100) / 10,
					background_task_id: task.id,
				};
				return {
					content: [{ type: "text" as const, text }],
					details: { backgroundTaskId: task.id, ...outputFileDetails(current) },
					structuredContent,
				};
			};

			try {
				if (signal?.aborted) controller.abort();
				else signal?.addEventListener("abort", forwardAbort, { once: true });
				if (!explicitTimeout && !background) armIdleTimer(idleTimeoutMs);
				const execution = ops.exec(spawnContext.command, spawnContext.cwd, {
					onData: handleData,
					signal: controller.signal,
					timeout: explicitTimeout ? timeout : defaultTimeout,
					env: spawnContext.env,
					onSpawn: handleSpawn,
				});
				const settled = execution.then(
					(result): ExecutionResult => ({ kind: "exited", exitCode: result.exitCode }),
					(error: unknown): ExecutionResult => ({ kind: "failed", error }),
				);
				if (background) {
					// Detach once the pid is known, which lets the task report metrics and kill its process
					// group; operations that never report one are detached after a short wait.
					void spawned.then(requestDetach);
					spawnWaitTimer = setTimeout(() => requestDetach?.(), BACKGROUND_SPAWN_WAIT_MS);
				}
				const outcome = await Promise.race([settled, detachRequested]);
				// Stop the idle timer once the command settles, so the awaits below cannot report it idle.
				clearTimeout(idleTimer);
				if (outcome.kind === "detach") return await detach(outcome.manager, settled);

				if (outcome.kind === "failed") {
					const err = outcome.error;
					const snapshot = await finishOutput();
					const { text } = formatOutput(snapshot, "");
					if (idleTimedOut) {
						throw new Error(appendStatus(text, idleTimeoutStatus));
					}
					if (err instanceof Error && err.message === "aborted") {
						throw new Error(appendStatus(text, "Command aborted"));
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutSecs = err.message.split(":")[1];
						let status = `Command timed out after ${timeoutSecs} seconds`;
						if (err instanceof ShellTimeoutError && err.shellExit) {
							// Both facts matter: the command's real result, and that its background processes
							// were still writing output when the timeout hit (#11613).
							status += `. The shell exited with code ${err.shellExit.exitCode} after ${err.shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
						}
						if (!explicitTimeout) {
							status += `${err instanceof ShellTimeoutError && err.shellExit ? "" : "."} This is the total limit for commands without a timeout. If it legitimately needs longer, rerun it with an explicit timeout in seconds.`;
						}
						throw new Error(appendStatus(text, status));
					}
					throw err;
				}
				const exitCode = outcome.exitCode;

				const snapshot = await finishOutput();
				const { text: outputText, details } = formatOutput(snapshot);
				// Custom operations may resolve instead of rejecting once aborted.
				if (idleTimedOut) {
					throw new Error(appendStatus(formatOutput(snapshot, "").text, idleTimeoutStatus));
				}
				const fullOutput = await output.readFullOutput(STRUCTURED_OUTPUT_MAX_BYTES);
				if (exitCode === null) {
					throw new Error(appendStatus(outputText, "Command terminated without an exit code"));
				}
				const wallTimeSeconds = Math.round((performance.now() - startedAt) / 100) / 10;
				const structuredContent: BashToolOutput = {
					output: fullOutput.content,
					truncated: fullOutput.truncated,
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "saved"
						? { full_output_path: snapshot.fullOutputFile.path }
						: {}),
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "failed"
						? { full_output_error: snapshot.fullOutputFile.error }
						: {}),
					exit_code: exitCode,
					wall_time_seconds: wallTimeSeconds,
				};
				if (exitCode !== 0) {
					return {
						content: [{ type: "text", text: appendStatus(outputText, `Command exited with code ${exitCode}`) }],
						details,
						structuredContent,
						isError: true,
					};
				}
				return { content: [{ type: "text", text: outputText }], details, structuredContent };
			} finally {
				clearUpdateTimer();
				if (idleTimer) clearTimeout(idleTimer);
				if (spawnWaitTimer) clearTimeout(spawnWaitTimer);
				signal?.removeEventListener("abort", forwardAbort);
			}
		},
		...createShellRenderers(config.prompt),
	};
}

/** Where a snapshot's full output went: its file, or why it could not be saved. */
function outputFileDetails(snapshot: OutputSnapshot): Pick<BashToolDetails, "fullOutputPath" | "fullOutputError"> {
	const file = snapshot.fullOutputFile;
	if (file === undefined) return {};
	return file.kind === "saved" ? { fullOutputPath: file.path } : { fullOutputError: file.error };
}

const bashToolConfig: ShellToolConfig = {
	name: "bash",
	label: "bash",
	shellName: "bash",
	prompt: "$",
	promptSnippet: bashToolSystemPromptContribution.snippet,
	promptGuidelines: bashToolSystemPromptContribution.guidelines,
	tempFilePrefix: "pi-bash",
};

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	return createShellToolDefinition(cwd, bashToolConfig, options);
}

export function createBashTool(cwd: string, options?: BashToolOptions): TypeBoxAgentTool<typeof bashSchema> {
	const definition = createBashToolDefinition(cwd, options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, {
		promptSnippet: definition.promptSnippet,
		promptGuidelines: definition.promptGuidelines,
	});
	return tool;
}
