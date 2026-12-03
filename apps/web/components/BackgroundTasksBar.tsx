"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useBackgroundTasks } from "@/hooks/useBackgroundTasks";
import { formatMegabytes, type BackgroundTaskView } from "@/lib/background-tasks";
import { formatTurnDuration } from "@/lib/turn-duration";
import type { Translate } from "@/lib/i18n/types";

interface Props {
  sessionId: string | undefined;
  /** Moves when a task started or ended, or the event stream reconnected. */
  revision: number;
  onStopFailed: (message: string) => void;
}

/**
 * The session's commands running in the background, under the composer: id, command, how long it
 * runs, its process tree's use (processes, CPU, memory) and Stop. Renders nothing while none run.
 */
export function BackgroundTasksBar({ sessionId, revision, onStopFailed }: Props) {
  const { t } = useI18n();
  const { tasks, clockOffsetMs, stop } = useBackgroundTasks(sessionId, revision);
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set());
  if (tasks.length === 0) return null;

  const stopTask = async (taskId: string) => {
    setStopping((ids) => new Set(ids).add(taskId));
    const refusal = await stop(taskId);
    setStopping((ids) => {
      const next = new Set(ids);
      next.delete(taskId);
      return next;
    });
    if (refusal) onStopFailed(t("backgroundTasks.stopFailed", { id: taskId, error: refusal }));
  };

  return (
    <div className="background-tasks-bar" role="region" aria-label={t("backgroundTasks.label")}>
      {tasks.map((task) => (
        <div key={task.id} className="background-task-row" title={task.command}>
          <span className="background-task-id">{task.id}</span>
          <span className="background-task-command">{task.command}</span>
          <span className="background-task-usage">
            <TaskElapsed startedAt={task.startedAt} clockOffsetMs={clockOffsetMs} />
            {task.metrics && <span>{metricsText(task.metrics, t)}</span>}
          </span>
          <button
            type="button"
            className="background-task-stop"
            disabled={stopping.has(task.id)}
            title={t("backgroundTasks.stopTitle", { id: task.id })}
            onClick={() => void stopTask(task.id)}
          >
            {stopping.has(task.id) ? t("backgroundTasks.stopping") : t("backgroundTasks.stop")}
          </button>
        </div>
      ))}
    </div>
  );
}

function metricsText(metrics: NonNullable<BackgroundTaskView["metrics"]>, t: Translate): string {
  return [
    t("backgroundTasks.processes", { count: metrics.processCount }),
    t("backgroundTasks.cpu", { percent: Math.round(metrics.cpuPercent) }),
    t("backgroundTasks.memory", { megabytes: formatMegabytes(metrics.rssBytes) }),
  ].join(" · ");
}

/** Ticks on its own each second, so only this span re-renders between polls. */
function TaskElapsed({ startedAt, clockOffsetMs }: { startedAt: number; clockOffsetMs: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span>{formatTurnDuration(now + clockOffsetMs - startedAt)}</span>;
}
