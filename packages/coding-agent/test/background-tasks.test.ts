import { describe, expect, it } from "vitest";
import {
	type BackgroundTaskCompletion,
	type BackgroundTaskEvent,
	BackgroundTaskManager,
	formatBackgroundTask,
} from "../src/core/background-tasks.ts";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";

function registerFake(manager: BackgroundTaskManager, initialOutput = "") {
	let complete: (completion: BackgroundTaskCompletion) => void = () => {};
	const completion = new Promise<BackgroundTaskCompletion>((resolve) => {
		complete = resolve;
	});
	const output = new OutputAccumulator({ tempFilePrefix: "pi-bg-test" });
	if (initialOutput) output.append(Buffer.from(initialOutput));
	let aborts = 0;
	const handle = manager.register({
		command: "npm run dev",
		cwd: "/project",
		startedAt: Date.now() - 5000,
		lastOutputAt: Date.now() - 2000,
		output,
		abort: () => {
			aborts++;
			complete({ kind: "aborted" });
		},
		completion,
	});
	return { handle, complete, aborts: () => aborts };
}

function collect(manager: BackgroundTaskManager): BackgroundTaskEvent[] {
	const events: BackgroundTaskEvent[] = [];
	manager.subscribe((event) => events.push(event));
	return events;
}

async function settle(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("BackgroundTaskManager", () => {
	it("reports a natural exit with its exit code, output tail and cause", async () => {
		const manager = new BackgroundTaskManager();
		const events = collect(manager);
		const { handle, complete } = registerFake(manager, "starting\n");
		handle.append(Buffer.from("ready\n"));

		expect(handle.id).toBe("bg-1");
		expect(events.map((event) => event.kind)).toEqual(["started"]);
		const running = await manager.get(handle.id);
		expect(running).toMatchObject({ status: "running", outputTail: "starting\nready\n", command: "npm run dev" });
		expect(running?.exitCode).toBeUndefined();

		complete({ kind: "exited", exitCode: 0 });
		await settle();

		const finished = events[1];
		if (finished?.kind !== "finished") throw new Error("Expected a finished event");
		expect(finished.cause).toBe("exited");
		expect(finished.task).toMatchObject({
			id: "bg-1",
			status: "completed",
			exitCode: 0,
			outputTail: "starting\nready\n",
		});
		expect(finished.task.wallTimeSeconds).toBeGreaterThanOrEqual(5);
		expect(manager.hasRunning()).toBe(false);
	});

	it("marks non-zero exits and time limits as failed", async () => {
		const manager = new BackgroundTaskManager();
		const first = registerFake(manager);
		const second = registerFake(manager);
		first.complete({ kind: "exited", exitCode: 2 });
		second.complete({ kind: "timedOut", note: "Stopped after 1800 seconds." });
		await settle();

		const [a, b] = await manager.list();
		expect(a).toMatchObject({ status: "failed", exitCode: 2 });
		expect(b).toMatchObject({ status: "failed", exitCode: null, note: "Stopped after 1800 seconds." });
	});

	it("stops a task as killed and does not report it as a natural exit", async () => {
		const manager = new BackgroundTaskManager();
		const events = collect(manager);
		const { handle, aborts } = registerFake(manager);

		const stopped = await manager.stop(handle.id);

		expect(aborts()).toBe(1);
		expect(stopped).toMatchObject({ status: "killed", exitCode: null });
		const finished = events.find((event) => event.kind === "finished");
		expect(finished?.kind === "finished" && finished.cause).toBe("stopped");
		// Stopping an ended task returns it unchanged.
		expect(await manager.stop(handle.id)).toMatchObject({ status: "killed" });
		expect(await manager.stop("bg-99")).toBeUndefined();
	});

	it("ends a task the user stopped with cause user_stopped, and keeps the first stopper's cause", async () => {
		const manager = new BackgroundTaskManager();
		const events = collect(manager);
		let complete: (completion: BackgroundTaskCompletion) => void = () => {};
		const completion = new Promise<BackgroundTaskCompletion>((resolve) => {
			complete = resolve;
		});
		let aborts = 0;
		// The abort settles the command only later, so both stop() calls overlap.
		const handle = manager.register({
			command: "npm run dev",
			cwd: "/project",
			startedAt: Date.now(),
			lastOutputAt: Date.now(),
			output: new OutputAccumulator({ tempFilePrefix: "pi-bg-test" }),
			abort: () => {
				aborts++;
				setTimeout(() => complete({ kind: "aborted" }), 20);
			},
			completion,
		});

		const [byUser, byAgent] = await Promise.all([
			manager.stop(handle.id, { by: "user" }),
			manager.stop(handle.id, { by: "agent" }),
		]);

		expect(aborts).toBe(1);
		expect(byUser).toMatchObject({ status: "killed", exitCode: null });
		expect(byAgent).toEqual(byUser);
		expect(
			events.filter((event) => event.kind === "finished").map((event) => event.kind === "finished" && event.cause),
		).toEqual(["user_stopped"]);
	});

	it("ignores output after the task ended", async () => {
		const manager = new BackgroundTaskManager();
		const { handle, complete } = registerFake(manager, "a\n");
		complete({ kind: "exited", exitCode: 0 });
		await settle();

		expect(() => handle.append(Buffer.from("late\n"))).not.toThrow();
		expect((await manager.get(handle.id))?.outputTail).toBe("a\n");
	});

	it("kills running tasks on dispose and kills tasks registered afterwards", async () => {
		const manager = new BackgroundTaskManager();
		const events = collect(manager);
		const running = registerFake(manager);

		manager.dispose();
		const late = registerFake(manager);
		await settle();

		expect(running.aborts()).toBe(1);
		expect(late.aborts()).toBe(1);
		const tasks = await manager.list();
		expect(tasks.map((task) => task.status)).toEqual(["killed", "killed"]);
		expect(
			events.filter((event) => event.kind === "finished").map((event) => event.kind === "finished" && event.cause),
		).toEqual(["disposed", "disposed"]);
	});

	it("formats a running task with metrics and silence", () => {
		const now = Date.now();
		const text = formatBackgroundTask(
			{
				id: "bg-3",
				command: "make",
				cwd: "/p",
				pid: 42,
				startedAt: now - 192_000,
				lastOutputAt: now - 65_000,
				status: "running",
				outputTail: "building\n",
				metrics: { processCount: 4, cpuPercent: 180.5, rssBytes: 2 * 1024 * 1024, topCommand: "cc1" },
			},
			now,
		);
		expect(text).toBe(
			[
				"bg-3: running for 3m 12s, last output 1m 5s ago (pid 42)",
				"Command: make",
				"Directory: /p",
				"Resources: 4 processes, CPU 180.5%, memory 2.0MB, busiest: cc1",
				"Output (end):\nbuilding",
			].join("\n"),
		);
	});
});
