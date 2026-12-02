import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { backgroundTaskProgram, formatMegabytes, listRunningBackgroundTasks } = await createJiti(import.meta.url).import("./background-tasks.ts");

const METRICS = { processCount: 2, cpuPercent: 98.4, rssBytes: 148 * 1024 * 1024, topCommand: "bun" };

test("only running tasks are listed, without their output, and nothing is sampled while none runs", async () => {
  let listed = 0;
  const tasks = [
    { id: "bg-1", command: "npm test", cwd: "/repo", startedAt: 1, lastOutputAt: 2, status: "completed", exitCode: 0, outputTail: "ok" },
    { id: "bg-2", command: "bun run dev", cwd: "/repo", pid: 42, startedAt: 3, lastOutputAt: 4, status: "running", outputTail: "listening", metrics: METRICS },
  ];
  const manager = {
    hasRunning: () => tasks.some((task) => task.status === "running"),
    list: async () => { listed += 1; return tasks; },
  };
  assert.deepEqual(await listRunningBackgroundTasks(manager), [{ id: "bg-2", command: "bun run dev", startedAt: 3, metrics: METRICS }]);
  tasks[1].status = "killed";
  // `list()` runs `ps` for each running task; with none running it is not asked at all.
  assert.deepEqual(await listRunningBackgroundTasks(manager), []);
  assert.equal(listed, 1);
  assert.deepEqual(await listRunningBackgroundTasks(undefined), []);
});

test("memory reads in megabytes, whole from 10 on", () => {
  assert.equal(formatMegabytes(148 * 1024 * 1024), "148");
  assert.equal(formatMegabytes(3.24 * 1024 * 1024), "3.2");
  assert.equal(formatMegabytes(0), "0");
});

test("a task is named by its busiest process, else by its command's first word", () => {
  assert.equal(backgroundTaskProgram({ id: "bg-1", command: "npm run dev", startedAt: 0, metrics: METRICS }), "bun");
  assert.equal(backgroundTaskProgram({ id: "bg-1", command: "  npm run dev", startedAt: 0 }), "npm");
  assert.equal(backgroundTaskProgram({ id: "bg-1", command: "", startedAt: 0 }), "bg-1");
});
