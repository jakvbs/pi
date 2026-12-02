import type { AgentMessage, AssistantMessage, ToolCallContent } from "./types";
import { isRecord } from "./is-record";

function streamingRawInput(block: Record<string, unknown>): string | undefined {
  if (typeof block.rawInput === "string") return block.rawInput;
  if (typeof block.partialJson === "string") return block.partialJson;
  if (typeof block.partialArgs === "string") return block.partialArgs;

  const customInput = isRecord(block.customInput) ? block.customInput : null;
  const property = customInput && typeof customInput.property === "string"
    ? customInput.property
    : null;
  const args = isRecord(block.arguments) ? block.arguments : null;
  return property && args && typeof args[property] === "string"
    ? args[property]
    : undefined;
}

function normalizeToolCallBlock(
  block: unknown,
  options: { includeStreamingRawInput?: boolean } = {},
): ToolCallContent | null {
  if (!isRecord(block) || block.type !== "toolCall") return null;
  const normalized: ToolCallContent = {
    type: "toolCall",
    toolCallId: typeof block.toolCallId === "string" ? block.toolCallId : (typeof block.id === "string" ? block.id : ""),
    toolName: typeof block.toolName === "string" ? block.toolName : (typeof block.name === "string" ? block.name : ""),
    input: typeof block.input === "object" && block.input !== null && !Array.isArray(block.input)
      ? block.input as Record<string, unknown>
      : (typeof block.arguments === "object" && block.arguments !== null && !Array.isArray(block.arguments)
        ? block.arguments as Record<string, unknown>
        : {}),
  };
  const rawInput = options.includeStreamingRawInput ? streamingRawInput(block) : undefined;
  return rawInput === undefined ? normalized : { ...normalized, rawInput };
}

function normalizeAssistantToolCalls(
  msg: AgentMessage,
  options: { includeStreamingRawInput?: boolean } = {},
): AgentMessage {
  // Non-assistant roles (user, toolResult, bashExecution, custom) are returned
  // unchanged — only assistant messages go through tool-call field normalization.
  if (msg.role !== "assistant") return msg;
  const content = (msg as AssistantMessage).content;
  if (!Array.isArray(content)) return msg;
  const normalized = content.map((block) => {
    const result = normalizeToolCallBlock(block, options);
    return result ?? block;
  });
  return { ...msg, content: normalized } as AgentMessage;
}

export function normalizeToolCalls(msg: AgentMessage): AgentMessage {
  return normalizeAssistantToolCalls(msg);
}

export function normalizeStreamingToolCalls(msg: AgentMessage): AgentMessage {
  return normalizeAssistantToolCalls(msg, { includeStreamingRawInput: true });
}

/** pi's message when a command it moved to the background ends by itself (`AgentSession`). */
export const BACKGROUND_TASK_MESSAGE_TYPE = "background_task";

/** What a `background_task` message's header shows of the ended task, read from its `details`. */
export interface BackgroundTaskMessageSummary {
  id: string;
  command: string;
  status: string;
  exitCode: number | null;
  wallTimeSeconds: number | null;
}

/**
 * The ended task in a `background_task` message's `details` (pi's `BackgroundTaskSnapshot`), or null
 * when they are not that shape: the message comes from the session file, written by any pi version.
 */
export function backgroundTaskMessageSummary(details: unknown): BackgroundTaskMessageSummary | null {
  if (!isRecord(details) || typeof details.id !== "string" || typeof details.command !== "string" || typeof details.status !== "string") {
    return null;
  }
  return {
    id: details.id,
    command: details.command,
    status: details.status,
    exitCode: typeof details.exitCode === "number" ? details.exitCode : null,
    wallTimeSeconds: typeof details.wallTimeSeconds === "number" && Number.isFinite(details.wallTimeSeconds) ? details.wallTimeSeconds : null,
  };
}
