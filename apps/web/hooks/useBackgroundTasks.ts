"use client";

import { useCallback, useEffect, useState } from "react";
import { usePageHiddenFor } from "./usePageHidden";
import type { BackgroundTaskView, BackgroundTasksResponse } from "@/lib/background-tasks";

/** How often the running tasks' resource use is read again while any runs and the page shows. */
export const BACKGROUND_TASKS_POLL_MS = 4000;

const NO_TASKS: readonly BackgroundTaskView[] = [];

export interface BackgroundTasksState {
  tasks: readonly BackgroundTaskView[];
  /** The server's clock minus this browser's when the list arrived: task times are the server's. */
  clockOffsetMs: number;
  /** Stop a task (pi kills its process tree); resolves with the refusal to show, or null. */
  stop: (taskId: string) => Promise<string | null>;
}

function backgroundTasksUrl(sessionId: string): string {
  return `/api/agent/${encodeURIComponent(sessionId)}/background-tasks`;
}

/**
 * The session's running background tasks (`GET /api/agent/[id]/background-tasks`). Read when the
 * session shows, when `revision` moves (a task started or ended, or the event stream reconnected,
 * which may mean a new runtime), and again every {@link BACKGROUND_TASKS_POLL_MS} only while a
 * task runs and the page is visible. A session without tasks costs one request per revision.
 */
export function useBackgroundTasks(sessionId: string | undefined, revision: number): BackgroundTasksState {
  const [list, setList] = useState<{ sessionId: string; tasks: readonly BackgroundTaskView[]; clockOffsetMs: number } | null>(null);
  const [reload, setReload] = useState(0);
  const hidden = usePageHiddenFor(0);

  useEffect(() => {
    if (!sessionId || hidden) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    const load = async () => {
      try {
        const response = await fetch(backgroundTasksUrl(sessionId), { cache: "no-store", signal: controller.signal });
        if (response.ok) {
          const body = await response.json() as BackgroundTasksResponse;
          running = body.tasks.length > 0;
          setList((previous) => (
            previous?.sessionId === sessionId && previous.tasks.length === 0 && body.tasks.length === 0
              ? previous
              : { sessionId, tasks: body.tasks, clockOffsetMs: body.now - Date.now() }
          ));
        }
      } catch {
        if (controller.signal.aborted) return;
        // A failed read keeps the last list; it is tried again while that list had tasks.
      }
      if (running && !controller.signal.aborted) timer = setTimeout(() => void load(), BACKGROUND_TASKS_POLL_MS);
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [hidden, reload, revision, sessionId]);

  const stop = useCallback(async (taskId: string): Promise<string | null> => {
    if (!sessionId) return null;
    try {
      const params = new URLSearchParams({ taskId });
      const response = await fetch(`${backgroundTasksUrl(sessionId)}?${params}`, { method: "DELETE", cache: "no-store" });
      if (response.ok) return null;
      const body = await response.json().catch(() => null) as { error?: unknown } | null;
      return typeof body?.error === "string" ? body.error : `HTTP ${response.status}`;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      setReload((value) => value + 1);
    }
  }, [sessionId]);

  const current = list && list.sessionId === sessionId ? list : null;
  return { tasks: current?.tasks ?? NO_TASKS, clockOffsetMs: current?.clockOffsetMs ?? 0, stop };
}
