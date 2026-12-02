import { type Static, Type } from "typebox";
import { type BackgroundTaskManager, type BackgroundTaskSnapshot, formatBackgroundTask } from "../background-tasks.ts";
import type { ToolDefinition } from "../extensions/types.ts";

export const BACKGROUND_TASK_TOOL_NAME = "background_task";

const backgroundTaskSchema = Type.Object({
	action: Type.Union([Type.Literal("list"), Type.Literal("status"), Type.Literal("stop")], {
		description: "list: all background tasks; status: one task; stop: kill a task's process tree",
	}),
	task_id: Type.Optional(Type.String({ description: "Task id such as bg-1; required for status and stop" })),
});

export type BackgroundTaskToolInput = Static<typeof backgroundTaskSchema>;

export interface BackgroundTaskToolDetails {
	tasks: BackgroundTaskSnapshot[];
}

/**
 * The tool that lists, inspects and stops the commands the shell tools moved to the background.
 * It reads the session's {@link BackgroundTaskManager}.
 */
export function createBackgroundTaskToolDefinition(
	manager: BackgroundTaskManager,
): ToolDefinition<typeof backgroundTaskSchema, BackgroundTaskToolDetails> {
	return {
		name: BACKGROUND_TASK_TOOL_NAME,
		label: "background task",
		description:
			"List, inspect or stop commands running in the background: those started with background: true and those moved there after a long time without output. Reports each task's state, elapsed and silent time, process count, CPU, memory, busiest process and the end of its output. A message already reports when a task exits, so use this only to look at a running task or stop it.",
		promptSnippet: "List, inspect or stop background commands",
		parameters: backgroundTaskSchema,
		// The session activates it when the first command moves to the background.
		defaultActive: false,
		async execute(_toolCallId, { action, task_id }: BackgroundTaskToolInput) {
			if (action === "list") {
				const tasks = await manager.list();
				const now = Date.now();
				const text =
					tasks.length === 0
						? "No background tasks."
						: tasks.map((task) => formatBackgroundTask(task, now)).join("\n\n---\n\n");
				return { content: [{ type: "text", text }], details: { tasks } };
			}
			if (!task_id) throw new Error(`task_id is required for action "${action}".`);
			const task = action === "stop" ? await manager.stop(task_id) : await manager.get(task_id);
			if (!task) throw new Error(`No background task ${task_id}.`);
			return { content: [{ type: "text", text: formatBackgroundTask(task) }], details: { tasks: [task] } };
		},
	};
}
