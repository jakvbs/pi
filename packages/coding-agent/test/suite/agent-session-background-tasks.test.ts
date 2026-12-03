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

	it("records a task the user stopped without starting a turn, and adds nothing for the agent's own stop", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", { command: "sleep 30", background: true }),
					fauxToolCall("bash", { command: "sleep 30", background: true }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("both started"),
		]);
		await harness.session.prompt("start two servers");
		expect(harness.session.isStreaming).toBe(false);
		// A turn the stop started would consume this.
		harness.faux.appendResponses([fauxAssistantMessage("unsolicited")]);
		const reports = () =>
			harness.session.messages.filter(
				(message): message is CustomMessage =>
					message.role === "custom" && message.customType === "background_task",
			);
		const events: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "custom") events.push(event.type);
			if (event.type === "agent_start") events.push(event.type);
		});

		const agentStopped = await harness.session.backgroundTasks.stop("bg-1");
		expect(agentStopped).toMatchObject({ status: "killed" });
		expect(reports()).toEqual([]);

		const userStopped = await harness.session.backgroundTasks.stop("bg-2", { by: "user" });
		expect(userStopped).toMatchObject({ status: "killed" });
		const [report] = reports();
		expect(reports()).toHaveLength(1);
		expect(report?.display).toBe(true);
		expect(report?.details).toEqual(userStopped);
		expect(report?.content).toMatch(/^Background task bg-2 was stopped by the user\.\n\nbg-2: killed after /);
		expect(report?.content).toContain("Command: sleep 30");
		expect(events).toEqual(["message_end"]);
		const persisted = harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "background_task");
		expect(persisted).toHaveLength(1);

		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(harness.session.isStreaming).toBe(false);
		expect(harness.faux.getPendingResponseCount()).toBe(1);
		expect(getAssistantTexts(harness)).toEqual(["", "both started"]);
		expect(harness.session.messages.at(-1)).toBe(report);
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
