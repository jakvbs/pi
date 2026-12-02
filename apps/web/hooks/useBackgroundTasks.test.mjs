import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { BACKGROUND_TASKS_POLL_MS, useBackgroundTasks } = await jiti.import("./useBackgroundTasks.ts");

const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.document = page;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve)); };
const TASK = { id: "bg-1", command: "bun run dev", startedAt: 1_000, metrics: { processCount: 2, cpuPercent: 98, rssBytes: 1, topCommand: "bun" } };

function setup(t) {
  mock.timers.enable({ apis: ["setTimeout"] });
  page.visibilityState = "visible";
  const requests = [];
  let tasks = [TASK];
  globalThis.fetch = async (url, init = {}) => {
    requests.push(`${init.method ?? "GET"} ${url}`);
    if (init.method === "DELETE") {
      tasks = [];
      return json({ task: { ...TASK, status: "killed" } });
    }
    return json({ now: 5_000, tasks });
  };
  t.after(() => {
    mock.timers.reset();
    delete globalThis.fetch;
  });
  return { requests, setTasks: (next) => { tasks = next; } };
}

test("the running tasks are read again only while one runs and the page shows", async (t) => {
  const { requests, setTasks } = setup(t);
  const hook = renderHook(({ revision }) => useBackgroundTasks("s1", revision), { revision: 0 });
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.tasks, [TASK]);
  assert.equal(typeof hook.result.clockOffsetMs, "number");
  assert.deepEqual(requests, ["GET /api/agent/s1/background-tasks"]);

  mock.timers.tick(BACKGROUND_TASKS_POLL_MS);
  await settle();
  assert.equal(requests.length, 2, "polled while a task runs");

  // Hidden: no polling; shown again: read at once.
  page.visibilityState = "hidden";
  page.dispatchEvent(new Event("visibilitychange"));
  hook.flush();
  mock.timers.tick(0);
  hook.flush();
  mock.timers.tick(BACKGROUND_TASKS_POLL_MS * 3);
  await settle();
  assert.equal(requests.length, 2);
  page.visibilityState = "visible";
  page.dispatchEvent(new Event("visibilitychange"));
  hook.flush();
  await settle();
  assert.equal(requests.length, 3);

  // None left: the polling stops.
  setTasks([]);
  mock.timers.tick(BACKGROUND_TASKS_POLL_MS);
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.tasks, []);
  mock.timers.tick(BACKGROUND_TASKS_POLL_MS * 3);
  await settle();
  assert.equal(requests.length, 4);

  // A task started (the SSE hint moves the revision): read again.
  setTasks([TASK]);
  hook.rerender({ revision: 1 });
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.tasks, [TASK]);
  assert.equal(requests.length, 5);
  hook.unmount();
});

test("Stop asks the server to kill the task, then reads the list again", async (t) => {
  const { requests } = setup(t);
  const hook = renderHook(() => useBackgroundTasks("s1", 0));
  await settle();
  hook.flush();
  assert.equal(await hook.result.stop("bg-1"), null);
  hook.flush();
  await settle();
  hook.flush();
  assert.deepEqual(requests.slice(1), ["DELETE /api/agent/s1/background-tasks?taskId=bg-1", "GET /api/agent/s1/background-tasks"]);
  assert.deepEqual(hook.result.tasks, []);
  hook.unmount();
});

test("a refused stop answers the server's reason", async (t) => {
  setup(t);
  globalThis.fetch = async (_url, init = {}) => init.method === "DELETE"
    ? json({ error: "No such background task" }, 404)
    : json({ now: 0, tasks: [TASK] });
  const hook = renderHook(() => useBackgroundTasks("s1", 0));
  await settle();
  hook.flush();
  assert.equal(await hook.result.stop("bg-9"), "No such background task");
  hook.unmount();
});
