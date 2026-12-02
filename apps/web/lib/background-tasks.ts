import type { BackgroundTaskManager, BackgroundTaskSnapshot, ProcessTreeMetrics } from "@earendil-works/pi-coding-agent";

/**
 * A running background task as a page and a parent's subagent status show it: what runs, since
 * when, and its process tree's resource use when it could be sampled (not on Windows). Never its
 * output, which the task's end reports in the transcript.
 */
export interface BackgroundTaskView {
  id: string;
  command: string;
  /** Epoch milliseconds, on the server's clock. */
  startedAt: number;
  metrics?: ProcessTreeMetrics;
}

/** `GET /api/agent/[id]/background-tasks`: the running tasks, and the server's clock to time them by. */
export interface BackgroundTasksResponse {
  now: number;
  tasks: BackgroundTaskView[];
}

/** The manager's running tasks, oldest first, each with a fresh sample of its process tree. */
export async function listRunningBackgroundTasks(manager: BackgroundTaskManager | undefined): Promise<BackgroundTaskView[]> {
  if (!manager?.hasRunning()) return [];
  const tasks = await manager.list();
  return tasks.filter((task) => task.status === "running").map(toBackgroundTaskView);
}

export function toBackgroundTaskView(task: BackgroundTaskSnapshot): BackgroundTaskView {
  return {
    id: task.id,
    command: task.command,
    startedAt: task.startedAt,
    ...(task.metrics ? { metrics: task.metrics } : {}),
  };
}

/** Resident memory in megabytes, whole from 10 on: `148`, `3.2`. */
export function formatMegabytes(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  return megabytes < 10 ? `${Math.round(megabytes * 10) / 10}` : `${Math.round(megabytes)}`;
}

/** The task's first word when `ps` named no process: `npm run dev` reads as `npm`. */
export function backgroundTaskProgram(task: BackgroundTaskView): string {
  return task.metrics?.topCommand ?? (task.command.trim().split(/\s+/, 1)[0] || task.id);
}
