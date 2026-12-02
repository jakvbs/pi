import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
