import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  createEventBus,
  getAgentDir,
  initTheme,
  SessionManager,
  SettingsManager,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike } from "./pi-types";
import { listRunningBackgroundTasks } from "./background-tasks";
import { watchMemoryStatus, type MemoryStatusWatch } from "./observational-memory";
import {
  subagentNotificationText,
  subagentToolDetails,
  type ResumeSubagentRequest,
  type StartSubagentRequest,
  type SubagentExecution,
  type SubagentExtensionRuntime,
} from "./subagent-extension";
import {
  readSubagentRun,
  resolveSubagentProfile,
  startableSubagentProfile,
  SUBAGENT_META_TYPE,
  SUBAGENT_STATUS_TYPE,
  SUBAGENT_RESULT_TYPE,
  selectSubagentExtensionTools,
  settleOrphanedSubagentStatus,
  configuredPackageRoots,
  subagentExtensionLoaderOptions,
  subagentToolOptions,
  withSubagentExtensionTools,
  type SubagentMetadata,
  type SubagentActiveTool,
  type SubagentProfile,
  type SubagentResultMetadata,
  type SubagentRunInfo,
} from "./subagents";
import type { SessionEntry } from "./types";
import type { DebugParentNotification, DebugSubagentRun } from "./debug-types";
import { buildSubagentPromptPlan } from "./subagent-prompt";
import { createSubagentSkillsBinding } from "./subagent-skills";
import { appendSubagentInputFiles, loadSubagentInputFiles, subagentInputLimits } from "./subagent-input";
import { getProjectTrustStatus } from "./project-trust";
import { resolveShellTools } from "./powershell-settings";
import { isBuiltInSubagentsEnabled, readSubagentSettings } from "./subagent-settings";
import { SubagentQueue } from "./subagent-queue";
import {
  allowedModelsText,
  modelReferenceLevel,
  parseSubagentModel,
  scopedThinkingLevel,
  THINKING_LEVELS,
} from "./subagent-model-scope";
import { findSubagentRole, withRoleReading, type SubagentRole } from "./subagent-roles";
import { addWorktree, getCheckoutRoot, removeWorktree } from "./worktree";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";

interface HostSession {
  readonly inner: AgentSessionLike;
  readonly sessionFile: string;
  readonly cwd: string;
  isAlive(): boolean;
  isRunning(): boolean;
  waitUntilReady(): Promise<void>;
  waitForCompactionContinuation?(): Promise<void> | undefined;
  /**
   * Wait for session_start before a run prompts the SDK session directly, past the wrapper's
   * `send()`; false when Stop or `signal` ended the wait and the run must not start.
   */
  prepareForRun?(signal: AbortSignal): Promise<boolean>;
}

export interface SubagentRuntimeDependencies {
  getSession(sessionId: string): HostSession | undefined;
  registerSession(
    inner: AgentSessionLike,
    options?: { exactSystemPrompt?: () => string; chatOnly?: boolean; memoryStatus?: MemoryStatusWatch },
  ): HostSession | void;
  reopenSession(sessionId: string, sessionFile: string): Promise<HostSession>;
  resolveSessionPath(sessionId: string): Promise<string | null>;
  invalidateSessionList(): void;
  isBuiltInSubagentsEnabled?(): boolean;
}

export interface SubagentController {
  readonly extensionRuntime: SubagentExtensionRuntime;
  get(sessionId: string): Promise<SubagentRunInfo | null>;
  steer(sessionId: string, message: string): Promise<void>;
  abort(sessionId: string): Promise<void>;
  /** A turn in a child's own chat ended: settles the run a restart cut off, if that is what the file holds. */
  settleDirectTurn(sessionId: string, aborted: boolean): void;
}

type StoredSubagentExecution = {
  run: SubagentRunInfo;
  completion: Promise<SubagentRunInfo>;
  abortRequested: boolean;
  /** Set once the turn limit ends the run; later steering is refused instead of starting another turn. */
  turnLimitReached?: boolean;
  /**
   * Set once the run has used its turns (`turnCount >= max_turns`): a report steered in from here
   * would buy a turn past the limit, and the limiter could then fail a run that had finished.
   */
  turnsUsed?: boolean;
  cancelQueued?: () => boolean;
  /** Ends the wait for the child's session_start before its prompt (`prepareChildRun()`). */
  startWait?: AbortController;
  /**
   * When this run (or resume) entered the run map, for the debug panel: a resumed run keeps the
   * first run's `createdAt`. Absent on a run stored before a hot reload.
   */
  dispatchedAt?: number;
  /** The tool calls the running run is executing, by call id, while `trackActiveTools()` follows it. */
  activeTools?: Map<string, SubagentActiveTool>;
};

/** A run's completion `notifyParent()` is delivering; `since` is absent on one added before a hot reload. */
type ParentNotification = Pick<SubagentRunInfo, "sessionId" | "parentSessionId" | "completedAt"> & { since?: number };

declare global {
  var __piSubagentRuns: Map<string, StoredSubagentExecution> | undefined;
  var __piSubagentQueue: SubagentQueue<SubagentRunInfo> | undefined;
  var __piSubagentConsumedResults: Map<string, string> | undefined;
  var __piSubagentParentNotifications: Set<ParentNotification> | undefined;
}
const SUBAGENT_CONTEXT_LIMIT = 50_000;
const PARENT_IDLE_POLL_MS = 200;

/**
 * A run prompts the SDK session its wrapper held at dispatch. The wrapper is idle while the run
 * waits in the queue, and one closed meanwhile (a project trust rebuild; the idle timer spares a
 * session with a run in the map) has disposed it: pi then persists none of the run's messages and
 * `lastAssistantStop()` reads no error, so a failed request read as completed with no output (#1590).
 */
const CLOSED_BEFORE_RUN = "Subagent session was closed before its run started. Start a new subagent instead.";

const TURN_LIMIT_INSTRUCTION = "You have reached your turn limit. Wrap up immediately and provide your final answer now.";

/**
 * How the last model request ended when `prompt()` resolved anyway: pi records a provider
 * failure, or a request stopped from the child's own chat, on the assistant message.
 */
function lastAssistantStop(sessionManager: { getEntries?: () => unknown }): { aborted?: true; error?: string } | undefined {
  const entries = sessionManager.getEntries?.();
  if (!Array.isArray(entries)) return undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as { type?: unknown; message?: { role?: unknown; stopReason?: unknown; errorMessage?: unknown } };
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    if (entry.message.stopReason === "aborted") return { aborted: true };
    if (entry.message.stopReason !== "error") return undefined;
    return { error: typeof entry.message.errorMessage === "string" && entry.message.errorMessage ? entry.message.errorMessage : "Provider returned an error" };
  }
  return undefined;
}

type RunMessage = { role?: unknown; stopReason?: unknown; content?: unknown };

function messageText(message: RunMessage): string {
  if (!Array.isArray(message.content)) return typeof message.content === "string" ? message.content.trim() : "";
  return message.content
    .map((block: { type?: unknown; text?: unknown }) => (block?.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("").trim();
}

type RunEntry = { type?: unknown; id?: unknown; targetId?: unknown; replacement?: { content?: unknown } | null; message?: RunMessage };

/**
 * A run's report: the text of every assistant message the run appended (entries from `from` on)
 * that ended its turn without tool calls, in order. A steer that reaches the child while it writes
 * its answer starts another turn after it, and that turn's reply (often a short acknowledgement)
 * alone would replace the report (#1726). Messages are read as pi projects them for the model: a
 * `context_edit` with no replacement drops one (pi's own recovery omits a provider error before
 * its retry and a `length`-truncated draft before its compaction retry), and one with a
 * replacement rewrites its content, the latest edit winning. The run's last message counts
 * however it ended, as `getLastAssistantText()` reads it, so a stopped or limited run keeps its
 * partial output. The session's entries are append-only, so compaction during the run keeps
 * earlier answers, and a resumed run never reports an earlier run's text.
 */
function runResultText(sessionManager: { getEntries?: () => unknown }, from: number): string | undefined {
  const entries = sessionManager.getEntries?.();
  if (!Array.isArray(entries)) return undefined;
  const runEntries = (entries as RunEntry[]).slice(from);
  // An edit always follows its target, so the run's own range holds every edit of its messages.
  const edits = new Map<unknown, RunEntry["replacement"]>();
  for (const entry of runEntries) if (entry?.type === "context_edit") edits.set(entry.targetId, entry.replacement);
  const messages = runEntries.flatMap((entry): RunMessage[] => {
    if (entry?.type !== "message" || entry.message?.role !== "assistant") return [];
    if (!edits.has(entry.id)) return [entry.message];
    const replacement = edits.get(entry.id);
    if (!replacement) return [];
    const content = typeof replacement.content === "string" ? [{ type: "text", text: replacement.content }] : replacement.content;
    return [{ ...entry.message, content }];
  });
  let last = messages.length - 1;
  // `getLastAssistantText()` passes over a request stopped before any output.
  while (last >= 0 && messages[last].stopReason === "aborted" && Array.isArray(messages[last].content) &&
    (messages[last].content as unknown[]).length === 0) last -= 1;
  const texts = messages.flatMap((message, index) => {
    const answer = index === last || (message.stopReason !== "error" && message.stopReason !== "aborted" &&
      !(Array.isArray(message.content) && message.content.some((block: { type?: unknown }) => block?.type === "toolCall")));
    const text = answer ? messageText(message) : "";
    return text ? [text] : [];
  });
  return texts.length ? texts.join("\n\n") : undefined;
}

function turnLimitError(turnLimit: number, undelivered: readonly string[]): string {
  const error = `Subagent reached its turn limit (${turnLimit}) without completing the task.`;
  if (undelivered.length === 0) return error;
  return `${error} These queued messages were not delivered:\n${undelivered.map((text) => `- ${text}`).join("\n")}`;
}

type TurnLimitedSession = Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"];

/**
 * Holds a run to the profile's `max_turns` through the SDK's awaited `finishTurn` hook: one
 * wrap-up turn when the SDK would otherwise continue, then `end`. Every run, a `resume`
 * included, counts from zero. Returns undefined with no limit; `restore()` undoes the hooks.
 */
function installTurnLimiter(
  inner: TurnLimitedSession,
  stored: StoredSubagentExecution,
  turnLimit: number | undefined,
): { error(): string | undefined; restore(): void } | undefined {
  if (!turnLimit) return undefined;
  let turnCount = 0;
  let maxTurnsReached = false;
  let undelivered: string[] = [];
  const previousFinishTurn = inner.agent.finishTurn;
  const previousSteeringMode = inner.agent.steeringMode;
  // Finalized events retain the SDK's terminate hint; tool-result messages do not.
  const terminatingTools = new Set<string>();
  const unsubscribeTools = inner.subscribe((event) => {
    if (event.type === "tool_execution_end" && event.result?.terminate === true) {
      terminatingTools.add(event.toolCallId);
    }
  });
  inner.agent.finishTurn = async (turn, signal) => {
    const decision = (await previousFinishTurn?.(turn, signal)) ?? undefined;
    const toolsContinue = turn.toolResults.some((message) => !terminatingTools.has(message.toolCallId));
    terminatingTools.clear();
    turnCount += 1;
    if (turnCount >= turnLimit) stored.turnsUsed = true;
    if (signal?.aborted || decision?.action === "end" ||
      turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return decision;
    const needsAnotherTurn = toolsContinue || decision?.action === "continue" || inner.agent.hasQueuedMessages();
    if (!needsAnotherTurn || turnCount < turnLimit) return decision;
    if (turnCount >= turnLimit + 1) {
      maxTurnsReached = true;
      stored.turnLimitReached = true;
      // AgentSession starts another run for anything still queued, past an `end`
      // decision, so the limit holds only once the queues are empty.
      const { steering, followUp } = inner.clearQueue();
      undelivered = [...undelivered, ...steering, ...followUp];
      return { action: "end" };
    }
    // The awaited SDK boundary delivers the instruction before the wrap-up request.
    // In one-at-a-time mode a steer queued earlier would take the wrap-up turn and
    // leave the instruction for later, so that turn takes everything queued.
    inner.agent.steeringMode = "all";
    await inner.steer(TURN_LIMIT_INSTRUCTION);
    return decision;
  };
  return {
    error: () => (maxTurnsReached ? turnLimitError(turnLimit, undelivered) : undefined),
    restore: () => {
      inner.agent.finishTurn = previousFinishTurn;
      inner.agent.steeringMode = previousSteeringMode;
      unsubscribeTools();
    },
  };
}

/**
 * The child's background tasks that still run, read live from its wrapper: a parent inspecting it
 * sees a server or a runaway command it left behind, and what that costs, even after its run ended.
 */
async function withBackgroundTasks(run: SubagentRunInfo, wrapper: HostSession | undefined): Promise<SubagentRunInfo> {
  if (!wrapper?.isAlive()) return run;
  const backgroundTasks = await listRunningBackgroundTasks(wrapper.inner.backgroundTasks);
  return backgroundTasks.length > 0 ? { ...run, backgroundTasks } : run;
}

/**
 * Follows the child's tool calls while its run executes, so `get()` can tell the parent which tool
 * a running child is in and since when: a child stuck in one command otherwise read only `is
 * running`, and a parent polling it could not tell a hang from progress. Returns the stop, which
 * clears what it tracked, so a settled run never reports a tool.
 */
function trackActiveTools(inner: Pick<AgentSessionLike, "subscribe">, stored: StoredSubagentExecution): () => void {
  const active = new Map<string, SubagentActiveTool>();
  stored.activeTools = active;
  const unsubscribe = inner.subscribe((event) => {
    if (event.type === "tool_execution_start") {
      active.set(event.toolCallId, { toolCallId: event.toolCallId, name: event.toolName, startedAt: new Date().toISOString() });
    } else if (event.type === "tool_execution_end") {
      active.delete(event.toolCallId);
    }
  });
  return () => {
    unsubscribe();
    if (stored.activeTools === active) stored.activeTools = undefined;
  };
}

/**
 * A child waits for its session_start before its prompt, as a prompt sent to the wrapper does.
 * The parent's Stop and `abort()` end the wait through `stored.startWait`, the child's own Stop
 * through the wrapper; either way the run is aborted before it starts.
 */
async function prepareChildRun(session: HostSession | void, stored: StoredSubagentExecution): Promise<void> {
  if (!session?.prepareForRun) return;
  const controller = new AbortController();
  stored.startWait = controller;
  try {
    if (stored.abortRequested) controller.abort();
    if (await session.prepareForRun(controller.signal)) return;
  } finally {
    stored.startWait = undefined;
  }
  stored.abortRequested = true;
  throw new Error("Stopped before the subagent session started");
}

function getSubagentRuns(): Map<string, StoredSubagentExecution> {
  if (!globalThis.__piSubagentRuns) globalThis.__piSubagentRuns = new Map();
  return globalThis.__piSubagentRuns;
}

/**
 * Take a run out of the run map unless a newer run of that session took its place; true when it
 * was still there. Runs call it from `finally` too: a throw before the result entry is written (a
 * session file append failing) must not leave it there, where it would read as running and keep
 * `hasUnsettledSubagentRun()` true for its parent until the server restarts.
 */
function dropSubagentRun(sessionId: string, stored: StoredSubagentExecution): boolean {
  const runs = getSubagentRuns();
  if (runs.get(sessionId) !== stored) return false;
  runs.delete(sessionId);
  return true;
}

/**
 * Runs whose completion `notifyParent()` is still delivering: the run has left the
 * run map, but the report reaches the parent only at its next turn boundary, or once it is ready
 * and idle. An entry leaves as soon as a parent run has taken the report (steered in) or the turn
 * it starts is under way, since that run then stands for it.
 */
function getParentNotifications(): Set<ParentNotification> {
  globalThis.__piSubagentParentNotifications ??= new Set();
  return globalThis.__piSubagentParentNotifications;
}

/**
 * Runs that can still start a turn in their parent: those in the run map, and notifications
 * not yet delivered whose result the parent has not collected with `get_subagent_result`
 * (`deliverParentNotification()` drops a collected one without a turn).
 */
function unsettledSubagentRuns(): ParentNotification[] {
  const consumed = getConsumedSubagentResults();
  return [
    ...[...getSubagentRuns().values()].map((stored) => stored.run),
    ...[...getParentNotifications()].filter((run) => !run.completedAt || consumed.get(run.sessionId) !== run.completedAt),
  ];
}

/**
 * Whether a subagent run under this session, at any depth, is still unsettled: its end can
 * start a turn there (`notifyParent()`, `triggerTurn`). A run counts from dispatch until its
 * result is written (the run map), then until its parent notification is steered into a running
 * parent or starts a turn there, or the delivery is dropped or fails. A hidden page keeps the session's event stream while this
 * holds (#1283), and a main session's run that ends meanwhile announces no completion: the
 * turn a report starts decides that (#1434).
 */
export function hasUnsettledSubagentRun(sessionId: string): boolean {
  return subagentFamily(sessionId, unsettledSubagentRuns()).size > 1;
}

/** `sessionId` and every session under it, at any depth, by the rows' direct parents. */
function subagentFamily(sessionId: string, runs: readonly Pick<SubagentRunInfo, "sessionId" | "parentSessionId">[]): Set<string> {
  const family = new Set([sessionId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const run of runs) {
      if (!family.has(run.parentSessionId) || family.has(run.sessionId)) continue;
      family.add(run.sessionId);
      grew = true;
    }
  }
  return family;
}

/**
 * The run map and the parent notifications for the debug panel: every row, or with a session id
 * the rows under it at any depth (the family `hasUnsettledSubagentRun()` walks). States, flags and
 * times only, never a task, a result, an error or a path. It reads the tables as they are: nothing
 * is created, cancelled or aborted.
 */
export function subagentDebugSnapshot(sessionId?: string): { runs: DebugSubagentRun[]; notifications: DebugParentNotification[] } {
  const stored = [...(globalThis.__piSubagentRuns?.values() ?? [])];
  const pending = [...(globalThis.__piSubagentParentNotifications ?? [])];
  const family = sessionId === undefined
    ? undefined
    : subagentFamily(sessionId, [...stored.map((entry) => entry.run), ...pending]);
  const under = (row: Pick<SubagentRunInfo, "parentSessionId">) => !family || family.has(row.parentSessionId);
  return {
    runs: stored.filter((entry) => under(entry.run)).map((entry) => ({
      sessionId: entry.run.sessionId,
      parentSessionId: entry.run.parentSessionId,
      status: typeof entry.run.status === "string" ? entry.run.status : "unknown",
      profile: typeof entry.run.profile === "string" && entry.run.profile ? entry.run.profile : null,
      background: entry.run.runInBackground === true,
      resumed: entry.run.resumed === true,
      dispatchedAt: typeof entry.dispatchedAt === "number" ? entry.dispatchedAt : null,
      abortRequested: entry.abortRequested === true,
      waitingToStart: Boolean(entry.startWait),
    })),
    notifications: pending.filter(under).map((row) => ({
      sessionId: row.sessionId,
      parentSessionId: row.parentSessionId,
      since: typeof row.since === "number" ? row.since : null,
    })),
  };
}

/** Every session `hasUnsettledSubagentRun()` holds for: the parents of the unsettled runs. */
export function getSessionIdsWithUnsettledSubagentRuns(): string[] {
  return [...new Set(unsettledSubagentRuns().map((run) => run.parentSessionId))];
}

function getSubagentQueue(): SubagentQueue<SubagentRunInfo> {
  if (!globalThis.__piSubagentQueue) globalThis.__piSubagentQueue = new SubagentQueue();
  return globalThis.__piSubagentQueue;
}

type SubagentRunIdentity = Pick<SubagentRunInfo, "sessionId" | "completedAt">;

/**
 * Runs whose terminal result the parent already collected with `get_subagent_result`,
 * keyed by subagent session ID and holding the collected run's `completedAt`. `resume` reruns
 * the same session ID, so the mark must name the run: a parent that polls *after* a run's
 * notification was delivered leaves a mark nothing consumes, and a bare session ID would let it
 * swallow the next run's notification (#987). `resume` deliberately does not clear the entry:
 * the parent can collect a run and resume it in the same turn while that run's notification is
 * still held, and the mark must keep suppressing it. A foreground run whose Agent wait expired
 * also notifies; collecting any terminal run can suppress its report. Each session holds at most
 * one entry.
 */
function getConsumedSubagentResults(): Map<string, string> {
  // A hot reload can leave the pre-#987 Set on globalThis; replace it rather than call Map methods on it.
  if (!(globalThis.__piSubagentConsumedResults instanceof Map)) globalThis.__piSubagentConsumedResults = new Map();
  return globalThis.__piSubagentConsumedResults;
}

function markResultConsumed(run: SubagentRunIdentity): void {
  // A terminal run without `completedAt` (interrupted) never notifies, so there is nothing to drop.
  if (!run.completedAt) return;
  getConsumedSubagentResults().set(run.sessionId, run.completedAt);
}

/** Take the mark only when it names this very run; a mark left by an earlier run is ignored. */
function takeResultConsumed(run: SubagentRunIdentity): boolean {
  const consumed = getConsumedSubagentResults();
  if (!run.completedAt || consumed.get(run.sessionId) !== run.completedAt) return false;
  consumed.delete(run.sessionId);
  return true;
}

const PARENT_NOTIFICATION_TYPE = "pi-web:subagent-notification";

function parentNotificationMessage(run: SubagentRunInfo) {
  return {
    customType: PARENT_NOTIFICATION_TYPE,
    content: subagentNotificationText(run),
    display: true,
    details: subagentToolDetails(run),
  };
}

/** The parent's copy of this run's notification: the details name the run, as the consumed mark does. */
function isParentNotificationFor(message: unknown, run: SubagentRunIdentity): boolean {
  const candidate = message as { role?: unknown; customType?: unknown; details?: { sessionId?: unknown; completedAt?: unknown } } | undefined;
  return candidate?.role === "custom" && candidate.customType === PARENT_NOTIFICATION_TYPE
    && candidate.details?.sessionId === run.sessionId && candidate.details.completedAt === run.completedAt;
}

/**
 * Whether pi takes a steer queued at this `turn_end` before the parent's next model call. It
 * does not after an error or aborted response, which end the run, or once Stop aborted it; nor
 * into a parent that is itself a subagent and has used its turns (`max_turns`): a steer there
 * would start a turn past the limit, or make AgentSession run again after the limiter's `end`,
 * and a run that answered could end as failed. An earlier queued message goes first in
 * the `one-at-a-time` steering mode, so the report waits for a turn whose queue is empty.
 */
function canSteerAfterTurn(parent: HostSession, parentSessionId: string, message: unknown): boolean {
  const stopReason = (message as { stopReason?: unknown } | undefined)?.stopReason;
  if (stopReason === "error" || stopReason === "aborted") return false;
  if (parent.inner.agent.signal?.aborted) return false;
  if (parent.inner.agent.hasQueuedMessages()) return false;
  const stored = getSubagentRuns().get(parentSessionId);
  return stored?.turnLimitReached !== true && stored?.turnsUsed !== true;
}

/**
 * A run lives in `getSubagentRuns()` from dispatch until its result entry is written, so a
 * persisted `running` / `queued` status reaching `get()` without that entry (and without a running
 * wrapper) was left by a process that stopped mid-run and will never be finished. Report it as
 * `interrupted` so `get_subagent_result({ wait: true })` returns instead of polling forever, and
 * `resume` can pick the session up again.
 */
function settleOrphanedRun(run: SubagentRunInfo): SubagentRunInfo {
  return { ...run, status: settleOrphanedSubagentStatus(run.status) };
}

/** The status of a run this process still holds, so a listing does not have to guess from its file. */
export function getLiveSubagentStatus(sessionId: string): SubagentRunInfo["status"] | undefined {
  return getSubagentRuns().get(sessionId)?.run.status;
}

/**
 * The child's model and thinking level. The model is the call's, else the role's, else the
 * profile's, else the parent's. The level is the call's (its `thinking`, or a level on its
 * `model`), else the role's (also when the call replaced the role's model), else the profile's
 * `thinking`, else the level on the profile's own model (as pi's `--thinking` beats
 * `--model x:level`), else the parent's. The parent's scope decides on the resolved model whatever
 * chose it: a pinned model refuses another level the call wrote, or the role wrote with its own
 * model, and otherwise runs at its pin.
 */
function resolveSubagentModel(
  runtime: ModelRuntime,
  request: Pick<StartSubagentRequest, "model" | "thinking">,
  role: SubagentRole | undefined,
  profile: SubagentProfile,
  parent: AgentSessionLike,
) {
  const call = request.model?.trim();
  const [source, reference] = call
    ? ["the call", call]
    : role
      ? [`role ${role.name}`, role.model]
      : profile.model
        ? [`profile ${profile.name}`, profile.model]
        : ["the parent", undefined];
  const parse = () => {
    try {
      return parseSubagentModel(runtime, reference);
    } catch (error) {
      if (parent.scopedModels.length === 0) throw error;
      throw new Error(`${error instanceof Error ? error.message : String(error)} (from ${source}). ${allowedModelsText(parent.scopedModels)}`);
    }
  };
  const parsed = parse();
  const model = parsed?.model ?? parent.model as ReturnType<ModelRuntime["getModel"]>;
  const modelLevel = call ? parsed?.thinkingLevel : undefined;
  if (request.thinking && modelLevel && request.thinking !== modelLevel) {
    throw new Error(`Subagent model ${call} and thinking ${request.thinking} name different levels; give the level once.`);
  }
  const callLevel = request.thinking ?? modelLevel;
  // A role's level is a default for whatever model the child runs; written with its own model, it
  // is that model's level, which a pin must match.
  const roleLevel = role && (call ? modelReferenceLevel(role.model) : parsed?.thinkingLevel);
  const written = callLevel ?? (call ? undefined : roleLevel);
  const pinned = model
    ? scopedThinkingLevel({
        model,
        level: written,
        source: request.thinking && !call ? `${source} with the call's thinking` : source,
      }, parent.scopedModels)
    : undefined;
  const thinkingLevel = pinned ?? written ?? roleLevel ?? profile.thinking ?? parsed?.thinkingLevel ?? parent.agent.state?.thinkingLevel;
  return { model, thinkingLevel };
}

function parentContextText(parent: HostSession): string {
  const messages = parent.inner.sessionManager.buildSessionContext().messages;
  const serialized = JSON.stringify(messages);
  if (serialized.length <= SUBAGENT_CONTEXT_LIMIT) return serialized;
  return `${serialized.slice(0, SUBAGENT_CONTEXT_LIMIT)}\n[Parent context truncated]`;
}

/**
 * pi creates a session file only once the session holds a user or assistant message, so a run
 * that ended before its prompt reached the model (stopped while queued or starting,
 * a provider without credentials) kept its metadata and result in memory only. Once the idle
 * child's wrapper was released, `get_subagent_result` and `resume` answered `Subagent not found`
 * for an id the parent had been given, and the session left the sidebar. Write the file when the
 * child is dispatched; `setSessionFile()` reloads it, so pi appends every later entry to it.
 * pi creates the session directory only with its own first write, so a child in a new cwd
 * (an isolated worktree) has none yet.
 */
function persistChildSession(sessionManager: SessionManager): void {
  const sessionFile = sessionManager.getSessionFile();
  const header = sessionManager.getHeader();
  if (!sessionFile || !header || existsSync(sessionFile)) return;
  const lines = [header, ...sessionManager.getEntries()].map((entry) => JSON.stringify(entry));
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, `${lines.join("\n")}\n`, { flag: "wx" });
  sessionManager.setSessionFile(sessionFile);
}

/**
 * `Agent`'s `repo` as the top-level directory of its checkout, refused before anything is created
 * when it is not an absolute path inside a Git checkout.
 */
async function subagentRepo(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error(`repo must be an absolute path to a Git repository, not ${JSON.stringify(path)}`);
  try {
    return await getCheckoutRoot(path);
  } catch {
    throw new Error(`repo is not a Git repository: ${path}`);
  }
}

/** Removes an isolated run's worktree; what went wrong, as the run's result records it. */
async function cleanupWorktree(
  repoCwd: string,
  worktree: { path: string; branch: string } | undefined,
): Promise<Pick<SubagentRunInfo, "worktreeCleanupError" | "worktreeLeftover">> {
  if (!worktree) return {};
  try {
    const { leftover } = await removeWorktree(repoCwd, worktree.path);
    return leftover ? { worktreeLeftover: leftover } : {};
  } catch (error) {
    return { worktreeCleanupError: `Worktree retained at ${worktree.path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Writes a settled run's result entry, which `readSubagentRun()` reads back, and returns the run as
 * recorded. An isolated run's entry keeps whether its worktree path still exists now, which decides
 * what the parent is told about it, live and read back alike (#1202): a checkout removed during
 * the run is gone though git's removal then failed, and a resumed run removes nothing.
 */
function recordResult(sessionManager: SessionManager, run: SubagentRunInfo): SubagentRunInfo {
  const recorded = run.worktreePath ? { ...run, worktreeExists: existsSync(run.worktreePath) } : run;
  const entry: SubagentResultMetadata = {
    version: 1,
    status: recorded.status as SubagentResultMetadata["status"],
    completedAt: recorded.completedAt!,
    ...(recorded.result ? { result: recorded.result } : {}),
    ...(recorded.error ? { error: recorded.error } : {}),
    ...(recorded.worktreeCleanupError ? { worktreeCleanupError: recorded.worktreeCleanupError } : {}),
    ...(recorded.worktreeExists !== undefined ? { worktreeExists: recorded.worktreeExists } : {}),
    ...(recorded.worktreeLeftover ? { worktreeLeftover: recorded.worktreeLeftover } : {}),
  };
  sessionManager.appendCustomEntry(SUBAGENT_RESULT_TYPE, entry);
  return recorded;
}

export function createSubagentController(
  dependencies: SubagentRuntimeDependencies,
): SubagentController {
  async function start(request: StartSubagentRequest): Promise<SubagentExecution> {
    const enabled = dependencies.isBuiltInSubagentsEnabled ?? isBuiltInSubagentsEnabled;
    if (!enabled()) throw new Error("Pi Web built-in sub-agents are disabled");
    const parentSessionId = request.parentContext.sessionManager.getSessionId();
    const parent = dependencies.getSession(parentSessionId);
    if (!parent?.isAlive()) throw new Error("Parent session is no longer available");
    if (!parent.sessionFile) throw new Error("Parent session must be persisted before starting a subagent");
    let isolatedWorktree: { path: string; branch: string } | undefined;
    const repo = request.repo === undefined ? undefined : await subagentRepo(request.repo);
    // The child works in `repo`, or cuts its worktree from it; the parent's cwd otherwise.
    const baseCwd = repo ?? parent.cwd;
    try {
      const profile = startableSubagentProfile(parent.cwd, request.profile);
      const role = request.role === undefined ? undefined : findSubagentRole(profile.name, profile.roles, request.role);

      const runInBackground = request.runInBackground ?? profile.runInBackground;
      const isolation = profile.isolation === "off" ? undefined : request.isolation ?? profile.isolation;
      const parentModelRuntime = (parent.inner as unknown as { modelRuntime: ModelRuntime }).modelRuntime;
      const resolveModel = () => resolveSubagentModel(parentModelRuntime, request, role, profile, parent.inner);
      // A model outside the parent's scope is refused here, before a worktree or child session
      // exists; every scoped model is one the parent's runtime knows. Without a scope this early
      // lookup only sizes `input_files` (#1199) and never fails: the model is resolved for real,
      // and a bad reference refused, once the child's services have refreshed the shared runtime
      // from models.json and registered its extensions' providers.
      let expected: ReturnType<typeof resolveModel> | undefined;
      try {
        expected = resolveModel();
      } catch (error) {
        if (parent.inner.scopedModels.length > 0) throw error;
      }
      // Sized by the window of the model expected to read the copy, and refused before a worktree
      // or child session exists.
      const inputFiles = loadSubagentInputFiles(parent.cwd, request.inputFiles ?? [], subagentInputLimits(expected?.model));
      if (isolation === "worktree") {
        isolatedWorktree = await addWorktree(baseCwd, `pi-web-agent-${randomUUID()}`);
      }
      const childCwd = isolatedWorktree?.path ?? baseCwd;
      const inheritContext = profile.inheritContext;
      // `parseProfileFile` already floors a positive profile `max_turns`, so it is an integer or absent.
      const turnLimit = profile.maxTurns;

      const agentDir = getAgentDir();
      // The child runs on the parent session's trust, as pi's `--approve` / `--no-approve`
      // decide a run: read once here, never written. Created trusted by default, a child
      // that loads no resources read the project settings of a folder never trusted; and
      // an isolated run's throwaway worktree has no decision of its own to find.
      const projectTrusted = getProjectTrustStatus(parent.cwd, agentDir).trusted;
      const settingsManager = SettingsManager.create(childCwd, agentDir, { projectTrusted });
      const inheritedParentContext = inheritContext
        ? `The following is the active conversation context from the parent session. Use it only as background for the delegated task:\n${parentContextText(parent)}`
        : undefined;
      const promptPlan = buildSubagentPromptPlan({
        profileSystemPrompt: profile.systemPrompt,
        tools: profile.tools,
        loadSkills: profile.loadSkills,
        loadExtensions: profile.loadExtensions,
        promptMode: profile.promptMode,
        task: appendSubagentInputFiles(role ? withRoleReading(role, request.task) : request.task, inputFiles),
        inheritedParentContext,
      });
      const chatOnly = promptPlan.chatOnly;
      const { appendSystemPrompt, delegatedTask } = promptPlan;
      const skillsBinding = createSubagentSkillsBinding({
        loadSkills: profile.loadSkills,
        skills: profile.skills,
        exactSystemPrompt: promptPlan.exactSystemPrompt,
      });
      const extensionFactories = [...(skillsBinding.loaderOptions.extensionFactories ?? [])];
      if (!chatOnly) initTheme();
      const eventBus = createEventBus();
      const memoryStatus = watchMemoryStatus(eventBus);
      const services = await createAgentSessionServices({
        cwd: childCwd,
        agentDir,
        modelRuntime: parentModelRuntime,
        settingsManager,
        resourceLoaderOptions: {
          eventBus,
          ...subagentExtensionLoaderOptions(profile, configuredPackageRoots(childCwd, agentDir, settingsManager)),
          ...skillsBinding.loaderOptions,
          ...(extensionFactories.length > 0 ? { extensionFactories } : {}),
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          ...(chatOnly || promptPlan.exactSystemPrompt !== undefined
            ? {
                systemPrompt: " ",
                systemPromptOverride: () => undefined,
              }
            : {}),
          appendSystemPrompt,
        },
      });

      // `ext:` selectors that `disallowed_tools` cancels out leave an empty list, which admits none.
      const allExtensionTools = profile.loadExtensions && profile.extensionTools === undefined;
      const extensionToolNames = profile.loadExtensions
        ? profile.extensionTools !== undefined
          ? selectSubagentExtensionTools(
            services.resourceLoader.getExtensions().extensions,
            profile.extensionTools,
            profile.disallowedExtensionTools,
          )
          : services.resourceLoader.getExtensions().extensions.flatMap((extension) => [...extension.tools.keys()])
        : [];
      const activeTools = resolveShellTools(
        withSubagentExtensionTools(profile.tools, extensionToolNames),
        settingsManager.getDefaultTools(),
      );

      const { model: childModel, thinkingLevel: thinking } = resolveModel();
      if (thinking && !THINKING_LEVELS.has(thinking as ThinkingLevel)) {
        throw new Error(`Invalid subagent thinking level: ${thinking}`);
      }

      const sessionManager = SessionManager.create(childCwd, undefined, { parentSession: parent.sessionFile });
      const createdAt = new Date().toISOString();
      const metadata: SubagentMetadata = {
        version: 1,
        parentSessionId,
        parentSessionPath: parent.sessionFile,
        parentToolCallId: request.parentToolCallId,
        profile: profile.name,
        description: request.description.trim() || profile.displayName,
        task: request.task,
        runInBackground,
        createdAt,
        ...(request.ticket ? { ticket: request.ticket } : {}),
        ...(repo ? { repo } : {}),
        ...(childModel ? { model: `${childModel.provider}/${childModel.id}` } : {}),
        resourceSnapshot: {
          version: 1,
          appendSystemPrompt: [...appendSystemPrompt],
          tools: [...activeTools],
          loadSkills: profile.loadSkills,
          ...(profile.skills !== undefined ? { skills: [...profile.skills] } : {}),
          loadExtensions: profile.loadExtensions,
          ...(allExtensionTools ? { allExtensionTools: true } : {}),
          ...(profile.extensions !== undefined ? { extensions: [...profile.extensions] } : {}),
          ...(promptPlan.exactSystemPrompt !== undefined ? { exactSystemPrompt: promptPlan.exactSystemPrompt } : {}),
        },
        ...(isolatedWorktree ? { worktreePath: isolatedWorktree.path, worktreeBranch: isolatedWorktree.branch } : {}),
      };
      sessionManager.appendCustomEntry(SUBAGENT_META_TYPE, metadata);
      sessionManager.appendSessionInfo(metadata.description);

      const { session: inner } = await createAgentSessionFromServices({
        services,
        sessionManager,
        model: childModel,
        ...(thinking ? { thinkingLevel: thinking as ThinkingLevel } : {}),
        scopedModels: [...parent.inner.scopedModels],
        ...subagentToolOptions({ tools: activeTools, allExtensionTools }),
      });
      persistChildSession(sessionManager);
      skillsBinding.setActiveToolsGetter(() => inner.getActiveToolNames());
      const childSession = dependencies.registerSession(inner, {
        ...(skillsBinding.getExactSystemPrompt !== undefined
          ? { exactSystemPrompt: skillsBinding.getExactSystemPrompt }
          : {}),
        chatOnly,
        memoryStatus,
      });

      const initialRun: SubagentRunInfo = {
        sessionId: inner.sessionId,
        sessionPath: inner.sessionFile ?? sessionManager.getSessionFile() ?? "",
        parentSessionId,
        parentToolCallId: request.parentToolCallId,
        profile: profile.name,
        description: metadata.description,
        task: request.task,
        runInBackground,
        status: "queued",
        createdAt,
        ...(request.ticket ? { ticket: request.ticket } : {}),
        ...(repo ? { repo } : {}),
        ...(isolatedWorktree ? { worktreePath: isolatedWorktree.path, worktreeBranch: isolatedWorktree.branch } : {}),
      };

      let resolveCompletion!: (run: SubagentRunInfo) => void;
      const completion = new Promise<SubagentRunInfo>((resolve) => { resolveCompletion = resolve; });
      const stored: StoredSubagentExecution = {
        run: initialRun,
        completion,
        abortRequested: false,
        dispatchedAt: Date.now(),
      };
      getSubagentRuns().set(initialRun.sessionId, stored);
      request.onUpdate?.(initialRun);
      dependencies.invalidateSessionList();

      const handleParentAbort = () => {
        stored.abortRequested = true;
        if (stored.run.status === "queued") stored.cancelQueued?.();
        else if (stored.startWait) stored.startWait.abort();
        else void inner.abort();
      };
      if (!runInBackground) {
        if (request.signal?.aborted) handleParentAbort();
        else request.signal?.addEventListener("abort", handleParentAbort, { once: true });
      }

      const runToResult = async (): Promise<SubagentRunInfo> => {
        // Reached only when the abort fires while the run is being queued, before `cancelQueued`
        // is set; a run aborted later in the queue ends in `finishQueuedAbort`.
        if (stored.abortRequested) {
          const cleanup = await cleanupWorktree(baseCwd, isolatedWorktree);
          const result = recordResult(sessionManager, {
            ...initialRun,
            status: "aborted",
            completedAt: new Date().toISOString(),
            ...cleanup,
          });
          stored.run = result;
          request.onUpdate?.(result);
          getSubagentRuns().delete(initialRun.sessionId);
          dependencies.invalidateSessionList();
          return result;
        }
        stored.run = { ...stored.run, status: "running" };
        sessionManager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "running" });
        request.onUpdate?.(stored.run);
        dependencies.invalidateSessionList();
        const limiter = installTurnLimiter(inner, stored, turnLimit);
        const stopTrackingTools = trackActiveTools(inner, stored);
        let result: SubagentRunInfo;
        const runStart = sessionManager.getEntries().length;
        try {
          if (childSession && !childSession.isAlive()) throw new Error(CLOSED_BEFORE_RUN);
          await prepareChildRun(childSession, stored);
          await inner.prompt(delegatedTask, { source: "rpc" });
          const continuation = childSession?.waitForCompactionContinuation?.();
          if (continuation) await continuation;
          const text = runResultText(sessionManager, runStart);
          const stop = stored.abortRequested ? undefined : lastAssistantStop(sessionManager);
          const aborted = stored.abortRequested || stop?.aborted === true;
          const errorMessage = aborted ? undefined : stop?.error ?? limiter?.error();
          result = {
            ...initialRun,
            status: aborted ? "aborted" : errorMessage ? "failed" : "completed",
            completedAt: new Date().toISOString(),
            ...(text ? { result: text } : {}),
            ...(errorMessage ? { error: errorMessage } : {}),
          };
        } catch (error) {
          const text = runResultText(sessionManager, runStart);
          const aborted = stored.abortRequested || request.signal?.aborted;
          result = {
            ...initialRun,
            status: aborted ? "aborted" : "failed",
            completedAt: new Date().toISOString(),
            ...(text ? { result: text } : {}),
            ...(!aborted
              ? { error: error instanceof Error ? error.message : String(error) }
              : {}),
          };
        } finally {
          limiter?.restore();
          stopTrackingTools();
          request.signal?.removeEventListener("abort", handleParentAbort);
        }

        result = recordResult(sessionManager, { ...result, ...await cleanupWorktree(baseCwd, isolatedWorktree) });
        stored.run = result;
        request.onUpdate?.(result);
        getSubagentRuns().delete(initialRun.sessionId);
        dependencies.invalidateSessionList();
        return result;
      };
      const execute = async (): Promise<SubagentRunInfo> => {
        try {
          return await runToResult();
        } finally {
          if (dropSubagentRun(initialRun.sessionId, stored)) dependencies.invalidateSessionList();
        }
      };

      const finishQueuedAbort = async () => {
        if (stored.run.status !== "queued") return;
        try {
          const result: SubagentRunInfo = { ...initialRun, status: "aborted", completedAt: new Date().toISOString() };
          const finalResult = recordResult(sessionManager, { ...result, ...await cleanupWorktree(baseCwd, isolatedWorktree) });
          stored.run = finalResult;
          request.onUpdate?.(finalResult);
          getSubagentRuns().delete(initialRun.sessionId);
          dependencies.invalidateSessionList();
          resolveCompletion(finalResult);
        } finally {
          if (dropSubagentRun(initialRun.sessionId, stored)) dependencies.invalidateSessionList();
        }
      };
      let queued: ReturnType<SubagentQueue<SubagentRunInfo>["enqueue"]>;
      try {
        queued = getSubagentQueue().enqueue(
          parentSessionId,
          readSubagentSettings().maxConcurrent,
          execute,
          (state) => {
            if (state === "queued") {
              sessionManager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "queued" });
            }
            request.onUpdate?.({ ...stored.run, status: state });
            stored.run = { ...stored.run, status: state };
            dependencies.invalidateSessionList();
          },
          finishQueuedAbort,
        );
      } catch (error) {
        request.signal?.removeEventListener("abort", handleParentAbort);
        if (dropSubagentRun(initialRun.sessionId, stored)) dependencies.invalidateSessionList();
        throw error;
      }
      stored.cancelQueued = queued.cancel;
      if (stored.abortRequested) queued.cancel();
      void queued.promise.then(resolveCompletion, (error) => {
        if (dropSubagentRun(initialRun.sessionId, stored)) dependencies.invalidateSessionList();
        resolveCompletion({ ...initialRun, status: "failed", completedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
      });

      return { run: stored.run, completion: stored.completion };
    } catch (error) {
      if (isolatedWorktree) {
        try { await removeWorktree(baseCwd, isolatedWorktree.path); } catch { /* preserve setup failure and avoid force deletion */ }
      }
      throw error;
    }
  }

  async function resume(request: ResumeSubagentRequest): Promise<SubagentExecution> {
    const enabled = dependencies.isBuiltInSubagentsEnabled ?? isBuiltInSubagentsEnabled;
    if (!enabled()) throw new Error("Pi Web built-in sub-agents are disabled");
    const parentSessionId = request.parentContext.sessionManager.getSessionId();
    const existing = await get(request.sessionId);
    if (!existing) throw new Error(`Subagent not found: ${request.sessionId}`);
    if (existing.parentSessionId !== parentSessionId) throw new Error("Subagent does not belong to this parent session");
    if (existing.status === "running" || existing.status === "queued") throw new Error("Subagent is already running");
    const parent = dependencies.getSession(parentSessionId);
    if (!parent?.isAlive()) throw new Error("Parent session is no longer available");
    const sessionPath = existing.sessionPath || await dependencies.resolveSessionPath(request.sessionId);
    if (!sessionPath) throw new Error(`Subagent session file not found: ${request.sessionId}`);
    let wrapper = dependencies.getSession(request.sessionId);
    if (!wrapper?.isAlive()) wrapper = await dependencies.reopenSession(request.sessionId, sessionPath);
    if (!wrapper.isAlive()) throw new Error("Subagent session is no longer available");
    if (wrapper.isRunning()) throw new Error("Subagent is already running");
    // The run prompts the SDK session directly, past the wrapper's `send()`, so refuse here as
    // `send()` does: an isolated child's worktree is removed when its run ends, and a run in the
    // missing folder would only let the model's tools fail (and `write` recreate it outside git).
    // The error reaches the model, so it also says what to do instead.
    if (!existsSync(wrapper.cwd)) throw new Error(`Directory does not exist: ${wrapper.cwd}. Start a new subagent instead.`);

    const runInBackground = request.runInBackground ?? existing.runInBackground;
    const initialRun: SubagentRunInfo = {
      ...existing,
      parentToolCallId: request.parentToolCallId,
      task: request.task,
      description: request.description.trim() || existing.description,
      runInBackground,
      status: "queued",
      completedAt: undefined,
      result: undefined,
      error: undefined,
      // Resume removes no worktree: this run's result says only whether it is still there.
      worktreeCleanupError: undefined,
      worktreeExists: undefined,
      worktreeLeftover: undefined,
      resumed: true,
    };
    const manager = wrapper.inner.sessionManager;
    // A spawn names the child after its description; a resume with a new one renames it (#1735),
    // through `setSessionName()` as pi's `/name` does, since the wrapper holds the session.
    const resumedDescription = request.description.trim();
    if (resumedDescription && resumedDescription !== manager.getSessionName()) {
      wrapper.inner.setSessionName(resumedDescription);
    }
    let resolveCompletion!: (run: SubagentRunInfo) => void;
    const completion = new Promise<SubagentRunInfo>((resolve) => { resolveCompletion = resolve; });
    const stored: StoredSubagentExecution = { run: initialRun, completion, abortRequested: false, dispatchedAt: Date.now() };
    getSubagentRuns().set(request.sessionId, stored);
    request.onUpdate?.(initialRun);
    dependencies.invalidateSessionList();
    const handleParentAbort = () => {
      stored.abortRequested = true;
      if (stored.run.status === "queued") stored.cancelQueued?.();
      else if (stored.startWait) stored.startWait.abort();
      else void wrapper!.inner.abort();
    };
    if (!runInBackground) {
      if (request.signal?.aborted) handleParentAbort();
      else request.signal?.addEventListener("abort", handleParentAbort, { once: true });
    }

    const runToResult = async (): Promise<SubagentRunInfo> => {
      if (stored.abortRequested) {
        const result = recordResult(manager, { ...initialRun, status: "aborted", completedAt: new Date().toISOString() });
        stored.run = result;
        getSubagentRuns().delete(request.sessionId);
        resolveCompletion(result);
        return result;
      }
      stored.run = { ...stored.run, status: "running" };
      manager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "running" });
      request.onUpdate?.(stored.run);
      let result: SubagentRunInfo;
      // Earlier runs' messages are on the same branch; only this run's answers are its result.
      const runStart = manager.getEntries().length;
      // The profile's turn limit holds for a resumed run as for the first, from zero again.
      const limiter = installTurnLimiter(
        wrapper!.inner as unknown as TurnLimitedSession,
        stored,
        resolveSubagentProfile(parent.cwd, existing.profile)?.maxTurns,
      );
      const stopTrackingTools = trackActiveTools(wrapper!.inner, stored);
      try {
        if (!wrapper!.isAlive()) throw new Error(CLOSED_BEFORE_RUN);
        await prepareChildRun(wrapper, stored);
        await wrapper!.inner.prompt(request.task, { source: "rpc" });
        const continuation = wrapper!.waitForCompactionContinuation?.();
        if (continuation) await continuation;
        const text = runResultText(manager, runStart);
        const stop = stored.abortRequested ? undefined : lastAssistantStop(manager);
        const aborted = stored.abortRequested || stop?.aborted === true;
        const errorMessage = aborted ? undefined : stop?.error ?? limiter?.error();
        result = {
          ...initialRun,
          status: aborted ? "aborted" : errorMessage ? "failed" : "completed",
          completedAt: new Date().toISOString(),
          ...(text ? { result: text } : {}),
          ...(errorMessage ? { error: errorMessage } : {}),
        };
      } catch (error) {
        const text = runResultText(manager, runStart);
        result = {
          ...initialRun,
          status: stored.abortRequested || request.signal?.aborted ? "aborted" : "failed",
          completedAt: new Date().toISOString(),
          ...(text ? { result: text } : {}),
          ...(!stored.abortRequested && !request.signal?.aborted ? { error: error instanceof Error ? error.message : String(error) } : {}),
        };
      } finally {
        limiter?.restore();
        stopTrackingTools();
        request.signal?.removeEventListener("abort", handleParentAbort);
      }
      result = recordResult(manager, result);
      stored.run = result;
      request.onUpdate?.(result);
      getSubagentRuns().delete(request.sessionId);
      dependencies.invalidateSessionList();
      return result;
    };
    const execute = async (): Promise<SubagentRunInfo> => {
      try {
        return await runToResult();
      } finally {
        if (dropSubagentRun(request.sessionId, stored)) dependencies.invalidateSessionList();
      }
    };
    const finishQueuedAbort = () => {
      if (stored.run.status !== "queued") return;
      try {
        const result = recordResult(manager, { ...initialRun, status: "aborted", completedAt: new Date().toISOString() });
        stored.run = result;
        request.onUpdate?.(result);
        getSubagentRuns().delete(request.sessionId);
        dependencies.invalidateSessionList();
        resolveCompletion(result);
      } finally {
        if (dropSubagentRun(request.sessionId, stored)) dependencies.invalidateSessionList();
      }
    };
    let queued: ReturnType<SubagentQueue<SubagentRunInfo>["enqueue"]>;
    try {
      queued = getSubagentQueue().enqueue(parentSessionId, readSubagentSettings().maxConcurrent, execute, (state) => {
        if (state === "queued") manager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "queued" });
        stored.run = { ...stored.run, status: state };
        request.onUpdate?.(stored.run);
        dependencies.invalidateSessionList();
      }, finishQueuedAbort);
    } catch (error) {
      request.signal?.removeEventListener("abort", handleParentAbort);
      if (dropSubagentRun(request.sessionId, stored)) dependencies.invalidateSessionList();
      throw error;
    }
    stored.cancelQueued = queued.cancel;
    if (stored.abortRequested) queued.cancel();
    void queued.promise.then(resolveCompletion, (error) => {
      if (dropSubagentRun(request.sessionId, stored)) dependencies.invalidateSessionList();
      resolveCompletion({ ...initialRun, status: "failed", completedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
    });
    return { run: stored.run, completion };
  }

  async function get(sessionId: string): Promise<SubagentRunInfo | null> {
    const stored = getSubagentRuns().get(sessionId);
    const wrapper = dependencies.getSession(sessionId);
    if (stored) {
      const run = stored.activeTools ? { ...stored.run, activeTools: [...stored.activeTools.values()] } : stored.run;
      return withBackgroundTasks(run, wrapper);
    }
    if (wrapper?.isAlive()) {
      const run = readSubagentRun(
        wrapper.inner.sessionManager.getEntries() as unknown as SessionEntry[],
        sessionId,
        wrapper.sessionFile,
      );
      if (run && wrapper.isRunning()) return withBackgroundTasks({ ...run, status: "running" }, wrapper);
      if (run) return withBackgroundTasks(settleOrphanedRun(run), wrapper);
    }
    const sessionPath = await dependencies.resolveSessionPath(sessionId);
    if (!sessionPath) return null;
    const manager = SessionManager.open(sessionPath);
    const run = readSubagentRun(manager.getEntries() as unknown as SessionEntry[], sessionId, sessionPath);
    return run && settleOrphanedRun(run);
  }

  async function steer(sessionId: string, message: string): Promise<void> {
    const wrapper = dependencies.getSession(sessionId);
    if (!wrapper?.isAlive() || !wrapper.isRunning()) throw new Error("Subagent is not running");
    if (getSubagentRuns().get(sessionId)?.turnLimitReached) throw new Error("Subagent reached its turn limit and is stopping; resume it to continue");
    if (!message.trim()) throw new Error("Steering message is required");
    await wrapper.inner.steer(message.trim());
  }

  async function stop(parentSessionId: string, sessionId: string): Promise<SubagentRunInfo> {
    const run = await get(sessionId);
    if (!run) throw new Error(`Subagent not found: ${sessionId}`);
    if (run.parentSessionId !== parentSessionId) throw new Error("Subagent does not belong to this parent session");
    if (run.status !== "running" && run.status !== "queued") throw new Error(`Subagent ${sessionId} is not running (${run.status})`);
    const stored = getSubagentRuns().get(sessionId);
    await abort(sessionId);
    // A turn typed into the chat of a child a restart cut off has no completion; its file holds the result.
    return stored ? await stored.completion : (await get(sessionId)) ?? run;
  }

  async function notifyParent(run: SubagentRunInfo): Promise<void> {
    const pending = { sessionId: run.sessionId, parentSessionId: run.parentSessionId, completedAt: run.completedAt, since: Date.now() };
    const notifications = getParentNotifications();
    notifications.add(pending);
    try {
      await deliverParentNotification(run, () => notifications.delete(pending));
    } finally {
      notifications.delete(pending);
    }
  }

  async function deliverParentNotification(run: SubagentRunInfo, onTurnStarted: () => void): Promise<void> {
    if (takeResultConsumed(run)) return;
    let parent = dependencies.getSession(run.parentSessionId);
    if (!parent?.isAlive()) {
      const sessionFile = await dependencies.resolveSessionPath(run.parentSessionId);
      if (!sessionFile) throw new Error(`Parent session not found: ${run.parentSessionId}`);
      parent = await dependencies.reopenSession(run.parentSessionId, sessionFile);
    }
    await parent.waitUntilReady();
    // A running parent takes the report into its current run (`steerIntoRun()`); one whose run
    // ends before the report got in is woken below once idle, as an idle parent is at once.
    while (parent.isAlive() && parent.isRunning()) {
      const outcome = await steerIntoRun(parent, run);
      if (outcome === "consumed") return;
      // The parent's run stands for this result from here: its end must not see it as pending.
      if (outcome === "delivered") return onTurnStarted();
    }
    if (takeResultConsumed(run)) return;
    if (!parent.isAlive()) throw new Error(`Parent session is no longer available: ${run.parentSessionId}`);
    const delivery = parent.inner.sendCustomMessage(parentNotificationMessage(run), { deliverAs: "followUp", triggerTurn: true });
    // pi starts the turn before its first await, and resolves only once that turn settled. From
    // here the parent's own run stands for this result: its end must not see the result as pending.
    if (parent.isRunning()) onTurnStarted();
    await delivery;
  }

  /**
   * Hand the report to a running parent as a steer, so its next model call in this run sees it.
   * The steer is queued only at a turn boundary (`turn_end`, after the tool batch), when pi polls
   * steering right away: a `get_subagent_result` call in that batch has returned and marked the
   * result consumed by then, so the parent never gets the report twice, and no Stop or
   * `clear_queue` can drop the queued message unseen. It is a custom message, which pi keeps out of
   * the composer's queue rows (they list steer texts), so it is never recalled as the user's text.
   * Resolves `delivered` once pi put it into the parent's context, `consumed` when the parent
   * collected the result itself, and `idle` when the run ended before the report got in (Stop,
   * an error, the report arriving after the run's last turn): the caller then wakes the parent.
   */
  function steerIntoRun(parent: HostSession, run: SubagentRunInfo): Promise<"delivered" | "consumed" | "idle"> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: "delivered" | "consumed" | "idle") => {
        if (settled) return;
        settled = true;
        clearInterval(idleCheck);
        // pi's emit loop walks its listener array, which unsubscribing splices: leaving inside the
        // handler would make the next listener (another child's report) miss this event.
        queueMicrotask(unsubscribe);
        resolve(outcome);
      };
      const unsubscribe = parent.inner.subscribe((event) => {
        if (settled) return;
        if (event.type === "message_end" && isParentNotificationFor(event.message, run)) return finish("delivered");
        if (event.type !== "turn_end") return;
        if (takeResultConsumed(run)) return finish("consumed");
        if (!canSteerAfterTurn(parent, run.parentSessionId, event.message)) return;
        parent.inner.sendCustomMessage(parentNotificationMessage(run), { deliverAs: "steer" }).catch((error) => {
          console.error("[pi-web] failed to steer subagent completion:", error instanceof Error ? error.message : error);
        });
      });
      const idleCheck = setInterval(() => {
        if (!parent.isAlive() || !parent.isRunning()) finish("idle");
      }, PARENT_IDLE_POLL_MS);
    });
  }

  async function abort(sessionId: string): Promise<void> {
    const wrapper = dependencies.getSession(sessionId);
    const stored = getSubagentRuns().get(sessionId);
    if (stored?.run.status === "queued") {
      stored.abortRequested = true;
      if (!stored.cancelQueued?.()) throw new Error("Subagent is no longer queued");
      return;
    }
    // Still waiting for its session_start: no run to stop yet, so the wait ends instead.
    if (stored?.startWait) {
      stored.abortRequested = true;
      stored.startWait.abort();
      return;
    }
    if (!wrapper?.isAlive() || !wrapper.isRunning()) throw new Error("Subagent is not running");
    if (stored) stored.abortRequested = true;
    await wrapper.inner.abort();
  }

  function settleDirectTurn(sessionId: string, aborted: boolean): void {
    // A run in the map records its own result, and a settled run keeps its report.
    if (getSubagentRuns().has(sessionId)) return;
    const wrapper = dependencies.getSession(sessionId);
    if (!wrapper?.isAlive()) return;
    const manager = wrapper.inner.sessionManager;
    const run = readSubagentRun(manager.getEntries() as unknown as SessionEntry[], sessionId, wrapper.sessionFile);
    if (!run || (run.status !== "running" && run.status !== "queued")) return;
    const text = wrapper.inner.getLastAssistantText()?.trim();
    const stop = aborted ? undefined : lastAssistantStop(manager);
    recordResult(manager, {
      ...run,
      status: aborted || stop?.aborted ? "aborted" : stop?.error ? "failed" : "completed",
      completedAt: new Date().toISOString(),
      ...(text ? { result: text } : {}),
      ...(stop?.error ? { error: stop.error } : {}),
    });
    dependencies.invalidateSessionList();
  }

  return {
    extensionRuntime: { start, resume, get, steer, stop, notifyParent, markResultConsumed },
    get,
    steer,
    abort,
    settleDirectTurn,
  };
}
