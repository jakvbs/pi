import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BackgroundTaskEvent, BackgroundTaskManager } from "../src/core/background-tasks.ts";
import { type BashOperations, createBashTool } from "../src/core/tools/bash.ts";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
	const error = await promise.then(
		() => undefined,
		(err: unknown) => err,
	);
	expect(error).toBeInstanceOf(Error);
	return (error as Error).message;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitUntilDead(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isAlive(pid)) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return !isAlive(pid);
}

describe("bash default idle timeout and total limit", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-bash-idle-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it.skipIf(process.platform === "win32")(
		"stops a silent command without timeout and kills its process tree",
		async () => {
			const pidFile = join(dir, "child.pid");
			const bash = createBashTool(dir, { idleTimeout: 0.3, defaultTimeout: 30 });
			const startedAt = Date.now();

			const message = await rejectionMessage(
				bash.execute("idle-silent", { command: `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait` }),
			);

			expect(Date.now() - startedAt).toBeLessThan(5_000);
			expect(message).toBe(
				"Command produced no output for 0.3 seconds and was stopped (the idle limit for commands without a timeout). If it legitimately runs longer without output, rerun it with an explicit timeout in seconds.",
			);
			const childPid = Number(readFileSync(pidFile, "utf-8").trim());
			expect(await waitUntilDead(childPid, 2_000)).toBe(true);
		},
	);

	it.skipIf(process.platform === "win32")("keeps the output written before the idle stop", async () => {
		const bash = createBashTool(dir, { idleTimeout: 0.3, defaultTimeout: 30 });

		const message = await rejectionMessage(bash.execute("idle-partial", { command: "echo started; sleep 30" }));

		expect(message).toMatch(/^started\s+Command produced no output for 0\.3 seconds and was stopped/);
	});

	it.skipIf(process.platform === "win32")(
		"lets a command that keeps writing output run past the idle window",
		async () => {
			const bash = createBashTool(dir, { idleTimeout: 0.3, defaultTimeout: 30 });

			const result = await bash.execute("idle-periodic", {
				command: "for i in 1 2 3 4 5 6 7 8; do echo tick $i; sleep 0.1; done",
			});

			expect(result.isError).toBeUndefined();
			expect(textOf(result)).toBe(`${Array.from({ length: 8 }, (_, i) => `tick ${i + 1}`).join("\n")}\n`);
		},
	);

	it.skipIf(process.platform === "win32")("applies no idle limit when timeout is given", async () => {
		const bash = createBashTool(dir, { idleTimeout: 0.2, defaultTimeout: 30 });

		const result = await bash.execute("idle-explicit", { command: "sleep 0.6; echo done", timeout: 5 });

		expect(result.isError).toBeUndefined();
		expect(textOf(result)).toBe("done\n");
	});

	it.skipIf(process.platform === "win32")("stops a noisy command without timeout at the total limit", async () => {
		const bash = createBashTool(dir, { idleTimeout: 5, defaultTimeout: 0.4 });
		const startedAt = Date.now();

		const message = await rejectionMessage(
			bash.execute("idle-noisy", { command: "while true; do echo tick; sleep 0.05; done" }),
		);

		expect(Date.now() - startedAt).toBeLessThan(5_000);
		expect(message).toMatch(
			/tick\s+Command timed out after 0\.4 seconds\. This is the total limit for commands without a timeout\. If it legitimately needs longer, rerun it with an explicit timeout in seconds\.$/,
		);
	});

	it("keeps an explicit timeout's plain message", async () => {
		const bash = createBashTool(dir, { idleTimeout: 5, defaultTimeout: 30 });
		const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("setInterval(() => {}, 1000)")}`;

		const message = await rejectionMessage(bash.execute("idle-explicit-timeout", { command, timeout: 0.2 }));

		expect(message).toBe("Command timed out after 0.2 seconds");
	});

	it("reports a caller abort as aborted, not idle", async () => {
		const bash = createBashTool(dir, { idleTimeout: 5, defaultTimeout: 30 });
		const controller = new AbortController();
		const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("setInterval(() => {}, 1000)")}`;
		setTimeout(() => controller.abort(), 100);

		const message = await rejectionMessage(bash.execute("idle-abort", { command }, controller.signal));

		expect(message).toBe("Command aborted");
	});

	it("passes the total limit and an abort signal to custom operations, and stops them when idle", async () => {
		const seen: Array<{ timeout: number | undefined; hasSignal: boolean }> = [];
		const operations: BashOperations = {
			exec: (_command, _cwd, { signal, timeout }) => {
				seen.push({ timeout, hasSignal: signal !== undefined });
				// Resolves instead of rejecting once aborted, as a custom backend may.
				return new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ exitCode: 137 })));
			},
		};
		const bash = createBashTool(dir, { operations, idleTimeout: 0.1, defaultTimeout: 42 });

		const message = await rejectionMessage(bash.execute("idle-custom", { command: "remote" }));

		expect(seen).toEqual([{ timeout: 42, hasSignal: true }]);
		expect(message).toMatch(/^Command produced no output for 0\.1 seconds and was stopped/);
	});

	it("names the limits in the tool description", () => {
		const bash = createBashTool(dir, { idleTimeout: 180, defaultTimeout: 1800 });

		expect(bash.description).toContain("stopped after 180 seconds without output or 1800 seconds in total");
	});
});

describe("bash background tasks", () => {
	let dir: string;
	let manager: BackgroundTaskManager;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-bash-bg-"));
		manager = new BackgroundTaskManager();
	});

	afterEach(() => {
		manager.dispose();
		rmSync(dir, { recursive: true, force: true });
	});

	function nextFinished(): Promise<Extract<BackgroundTaskEvent, { kind: "finished" }>> {
		return new Promise((resolve) => {
			const unsubscribe = manager.subscribe((event) => {
				if (event.kind !== "finished") return;
				unsubscribe();
				resolve(event);
			});
		});
	}

	it.skipIf(process.platform === "win32")(
		"moves a quiet command to the background instead of stopping it, and reports its exit",
		async () => {
			const bash = createBashTool(dir, { idleTimeout: 0.3, defaultTimeout: 30, backgroundTasks: manager });
			const finished = nextFinished();

			const result = await bash.execute("bg-idle", { command: "echo started; sleep 1; echo finished" });

			expect(result.isError).toBeUndefined();
			const text = textOf(result);
			expect(text).toMatch(
				/^No output for 0\.3s, so the command moved to the background as bg-1 and keeps running\./,
			);
			expect(text).toContain("bg-1: running for");
			expect(text).toContain("Resources: ");
			expect(text).toContain("Output (end):\nstarted");
			expect(text).toContain('background_task (task_id "bg-1")');
			expect(result.details).toMatchObject({ backgroundTaskId: "bg-1" });
			expect(result.structuredContent).toMatchObject({ output: "started\n", background_task_id: "bg-1" });

			const event = await finished;
			expect(event.cause).toBe("exited");
			expect(event.task).toMatchObject({ status: "completed", exitCode: 0, outputTail: "started\nfinished\n" });
		},
	);

	it.skipIf(process.platform === "win32")(
		"starts a command in the background at once with background: true",
		async () => {
			const pidFile = join(dir, "child.pid");
			const bash = createBashTool(dir, { idleTimeout: 30, defaultTimeout: 30, backgroundTasks: manager });
			const startedAt = Date.now();

			const result = await bash.execute("bg-flag", {
				command: `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`,
				background: true,
			});

			expect(Date.now() - startedAt).toBeLessThan(5_000);
			expect(textOf(result)).toMatch(/^Started in the background as bg-1\./);
			const task = await manager.get("bg-1");
			expect(task?.status).toBe("running");
			expect(task?.pid).toBeGreaterThan(0);

			const stopped = await manager.stop("bg-1");
			expect(stopped?.status).toBe("killed");
			const childPid = Number(readFileSync(pidFile, "utf-8").trim());
			expect(await waitUntilDead(childPid, 2_000)).toBe(true);
		},
	);

	it.skipIf(process.platform === "win32")("keeps the total limit on a command in the background", async () => {
		const bash = createBashTool(dir, { idleTimeout: 0.2, defaultTimeout: 0.8, backgroundTasks: manager });
		const finished = nextFinished();

		await bash.execute("bg-total", { command: "sleep 30" });
		const event = await finished;

		expect(event.cause).toBe("exited");
		expect(event.task).toMatchObject({
			status: "failed",
			exitCode: null,
			note: "Stopped after 0.8 seconds (the total limit for commands without a timeout).",
		});
	});

	it.skipIf(process.platform === "win32")(
		"does not stop a command in the background when the caller aborts",
		async () => {
			const bash = createBashTool(dir, { idleTimeout: 30, defaultTimeout: 30, backgroundTasks: manager });
			const controller = new AbortController();

			await bash.execute("bg-abort", { command: "sleep 30", background: true }, controller.signal);
			controller.abort();
			await new Promise((resolve) => setTimeout(resolve, 100));

			expect((await manager.get("bg-1"))?.status).toBe("running");
		},
	);

	it.skipIf(process.platform === "win32")("kills running tasks when the manager is disposed", async () => {
		const pidFile = join(dir, "child.pid");
		const bash = createBashTool(dir, { idleTimeout: 30, defaultTimeout: 30, backgroundTasks: manager });

		await bash.execute("bg-dispose", {
			command: `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`,
			background: true,
		});
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				if (readFileSync(pidFile, "utf-8").trim()) break;
			} catch {}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		manager.dispose();

		const childPid = Number(readFileSync(pidFile, "utf-8").trim());
		expect(await waitUntilDead(childPid, 2_000)).toBe(true);
	});

	it("rejects background: true without a manager", async () => {
		const bash = createBashTool(dir);

		const message = await rejectionMessage(bash.execute("bg-none", { command: "true", background: true }));

		expect(message).toBe("Background execution is not available for this bash tool.");
	});

	it("names the background behavior in the tool description", () => {
		const bash = createBashTool(dir, { idleTimeout: 180, defaultTimeout: 1800, backgroundTasks: manager });

		expect(bash.description).toContain(
			"Without one, a command that writes no output for 180 seconds moves to the background and keeps running, up to 1800 seconds in total.",
		);
	});
});
