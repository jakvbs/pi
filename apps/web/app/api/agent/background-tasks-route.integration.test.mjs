import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
});

// Pi Web's own bash tool stands in for pi's: a command it moves to the background belongs to the
// session's manager, which the page lists with live resource use and stops.
test("a Pi Web session's bash backgrounds into the session; the route lists and stops it, the debug route counts it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-background-tasks-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let session;
  t.after(async () => {
    await session?.shutdown();
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  });
  const cwd = join(dir, "project");
  await mkdir(cwd);
  await writeFile(join(dir, "settings.json"), "{}");

  const { getRpcSession, startRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
  const { GET, DELETE } = await jiti.import("./[id]/background-tasks/route.ts");
  const { GET: debug } = await jiti.import("./debug/route.ts");
  const started = await startRpcSession("__new__background-tasks", "", cwd, {});
  session = started.session;
  const id = started.realSessionId;
  await session.waitUntilReady();
  const events = [];
  const customMessageEnds = [];
  session.onEvent((event) => {
    if (event.type === "background_task") events.push(event);
    if (event.type === "message_end" && event.message.role === "custom") customMessageEnds.push(event.message);
  });

  const context = { params: Promise.resolve({ id }) };
  const list = async () => (await GET(new Request(`http://localhost/api/agent/${id}/background-tasks`), context)).json();
  assert.deepEqual((await list()).tasks, []);

  const bash = session.inner.getToolDefinition("bash");
  assert.equal(
    session.inner.getAllTools().find((tool) => tool.name === "bash").sourceInfo.path,
    "<inline:pi-web-project-command-environment>",
    "Pi Web's bash, not pi's",
  );
  const result = await bash.execute("call-1", { command: "sleep 30", background: true }, undefined, undefined, undefined);
  assert.match(result.content[0].text, /bg-1/);
  assert.equal(session.hasRunningBackgroundTasks(), true);
  assert.equal(session.isRunning(), false);
  assert.ok(session.inner.getActiveToolNames().includes("background_task"), "pi turns its tool on with the first task");

  const listed = await list();
  assert.equal(typeof listed.now, "number");
  assert.equal(listed.tasks.length, 1);
  const [task] = listed.tasks;
  assert.equal(task.id, "bg-1");
  assert.equal(task.command, "sleep 30");
  assert.equal("outputTail" in task, false, "the page gets no output: the end's message has it");
  if (process.platform !== "win32") {
    assert.ok(task.metrics.processCount >= 1);
    assert.equal(typeof task.metrics.cpuPercent, "number");
    assert.ok(task.metrics.rssBytes > 0);
  }

  // The debug panel's view: id, start and resource use, never the command.
  const debugText = await (await debug(new Request(`http://localhost/api/agent/debug?session=${encodeURIComponent(id)}`))).text();
  const debugTasks = JSON.parse(debugText).session.backgroundTasks;
  assert.deepEqual(debugTasks.map((entry) => entry.id), ["bg-1"]);
  assert.ok(!debugText.includes("sleep 30"));

  const stop = (taskId) => DELETE(
    new Request(`http://localhost/api/agent/${id}/background-tasks${taskId === undefined ? "" : `?taskId=${taskId}`}`, { method: "DELETE" }),
    context,
  );
  assert.equal((await stop(undefined)).status, 400);
  assert.equal((await stop("bg-9")).status, 404);
  const stopped = await stop("bg-1");
  assert.equal(stopped.status, 200);
  assert.equal((await stopped.json()).task.status, "killed");
  assert.deepEqual((await list()).tasks, []);
  assert.equal(session.hasRunningBackgroundTasks(), false);
  assert.deepEqual(
    events.map(({ kind, taskId, status }) => ({ kind, taskId, status })),
    [{ kind: "started", taskId: "bg-1", status: "running" }, { kind: "finished", taskId: "bg-1", status: "killed" }],
  );

  // The user's Stop is recorded in the transcript for the agent's next turn, and starts none.
  const reports = session.inner.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "custom_message" && entry.customType === "background_task");
  assert.equal(reports.length, 1);
  assert.match(reports[0].content, /^Background task bg-1 was stopped by the user\.\n\nbg-1: killed after /);
  assert.equal(reports[0].display, true);
  assert.equal(reports[0].details.id, "bg-1");
  assert.equal(reports[0].details.status, "killed");
  assert.deepEqual(customMessageEnds.map((message) => message.customType), ["background_task"], "the stream shows it");
  assert.equal(session.isRunning(), false);
  assert.equal(session.inner.isStreaming, false);

  // An id the server holds nothing for: no tasks, and no wrapper started for it.
  const unknown = "00000000-0000-4000-8000-000000000000";
  const missing = await GET(new Request(`http://localhost/api/agent/${unknown}/background-tasks`), { params: Promise.resolve({ id: unknown }) });
  assert.deepEqual((await missing.json()).tasks, []);
  assert.equal(getRpcSession(unknown), undefined);
});
