import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { CustomMessage } from "../../src/core/messages.ts";
import { createHarness, getAssistantTexts, getToolResult, type Harness } from "./harness.ts";

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe.skipIf(process.platform === "win32")("AgentSession background tasks", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("activates background_task and wakes the agent when a background command exits", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.3; echo built", background: true })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("waiting for the build"),
			fauxAssistantMessage("build finished"),
		]);

		await harness.session.prompt("build in the background");

		expect(getToolResult(harness, "bash").content).toEqual([
			expect.objectContaining({ text: expect.stringMatching(/^Started in the background as bg-1\./) }),
		]);
		expect(harness.session.getActiveToolNames()).toContain("background_task");

		await waitFor(() => getAssistantTexts(harness).includes("build finished"));
		const report = harness.session.messages.find(
			(message): message is CustomMessage => message.role === "custom" && message.customType === "background_task",
		);
		expect(report?.display).toBe(true);
		expect(report?.content).toMatch(/^Background task bg-1 ended\.\n\nbg-1: completed with exit code 0 after /);
		expect(report?.content).toContain("Output (end):\nbuilt");
		expect(getAssistantTexts(harness)).toEqual(["", "waiting for the build", "build finished"]);
	});

	it("registers background_task inactive, and only with a shell tool", async () => {
		const toolNames = async (options: { allowedToolNames?: string[]; excludedToolNames?: string[] }) => {
			const harness = await createHarness(options);
			harnesses.push(harness);
			return {
				registered: harness.session.getAllTools().some((tool) => tool.name === "background_task"),
				active: harness.session.getActiveToolNames().includes("background_task"),
			};
		};

		expect(await toolNames({})).toEqual({ registered: true, active: false });
		expect(await toolNames({ allowedToolNames: ["read", "bash"] })).toEqual({ registered: true, active: false });
		expect(await toolNames({ allowedToolNames: ["read"] })).toEqual({ registered: false, active: false });
		expect(await toolNames({ excludedToolNames: ["bash", "powershell"] })).toEqual({
			registered: false,
			active: false,
		});
		expect(await toolNames({ excludedToolNames: ["background_task"] })).toEqual({ registered: false, active: false });
	});

	it("kills background commands when the session is disposed", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const pidFile = join(harness.tempDir, "child.pid");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", {
						command: `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`,
						background: true,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("started"),
		]);

		await harness.session.prompt("start a server");
		await waitFor(() => {
			try {
				return readFileSync(pidFile, "utf-8").trim().length > 0;
			} catch {
				return false;
			}
		});
		const childPid = Number(readFileSync(pidFile, "utf-8").trim());
		expect(isAlive(childPid)).toBe(true);

		harness.session.dispose();

		await waitFor(() => !isAlive(childPid), 2_000);
		expect((await harness.session.backgroundTasks.list()).map((task) => task.status)).toEqual(["killed"]);
	});
});
