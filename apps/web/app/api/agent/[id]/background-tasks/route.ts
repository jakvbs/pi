import { NextResponse } from "next/server";
import { listRunningBackgroundTasks, type BackgroundTasksResponse } from "@/lib/background-tasks";
import { getLiveRpcSession } from "@/lib/rpc-manager";

export const dynamic = "force-dynamic";
// The tasks live in this Node process's sessions.
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_TASK_ID_LENGTH = 64;

// GET /api/agent/[id]/background-tasks - The session's running background tasks, each with a
// fresh sample of its process tree (process count, CPU, memory, busiest process); none without a
// live wrapper. A read: it never starts a wrapper and leaves the idle timer alone.
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const tasks = await listRunningBackgroundTasks(getLiveRpcSession(id)?.inner.backgroundTasks);
  const body: BackgroundTasksResponse = { now: Date.now(), tasks };
  return NextResponse.json(body, { headers: NO_STORE });
}

// DELETE /api/agent/[id]/background-tasks?taskId=bg-1 - Stop a task: pi kills its process tree and
// records in the session that the user stopped it, without starting a turn.
// Answers the task's final snapshot once it ended (at most a few seconds).
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const taskId = new URL(req.url).searchParams.get("taskId");
  if (!taskId || taskId.length > MAX_TASK_ID_LENGTH) {
    return NextResponse.json({ error: "taskId required" }, { status: 400, headers: NO_STORE });
  }
  const manager = getLiveRpcSession(id)?.inner.backgroundTasks;
  const task = manager ? await manager.stop(taskId, { by: "user" }) : undefined;
  if (!task) return NextResponse.json({ error: "No such background task" }, { status: 404, headers: NO_STORE });
  return NextResponse.json({ task }, { headers: NO_STORE });
}
