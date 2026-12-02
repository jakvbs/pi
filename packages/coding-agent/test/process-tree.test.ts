import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parseProcessTable, sampleProcessTree, summarizeProcessTree } from "../src/utils/process-tree.ts";
import { killProcessTree } from "../src/utils/shell.ts";

const TABLE = [
	"    1     0     1   0.0  1200 /sbin/launchd",
	"  100     1   100   0.5  3000 /bin/bash",
	"  101   100   100  95.2 51200 /usr/local/bin/node",
	"  102   101   100   3.1  2048 esbuild",
	// Reparented to init after its parent exited, still in the group.
	"  103     1   100   1.0  1024 /bin/sleep",
	// Its own session (setsid), reachable only through its parent.
	"  104   101   104  10,5  4096 -zsh",
	"  200     1   200  50.0  9999 /usr/bin/unrelated",
	"garbage line",
	"",
].join("\n");

describe("process tree", () => {
	it("parses ps rows and skips other lines", () => {
		const rows = parseProcessTable(TABLE);
		expect(rows).toHaveLength(7);
		expect(rows[2]).toEqual({
			pid: 101,
			ppid: 100,
			pgid: 100,
			cpuPercent: 95.2,
			rssKib: 51200,
			command: "/usr/local/bin/node",
		});
		expect(rows[5].cpuPercent).toBe(10.5);
	});

	it("sums the group members and descendants of the root", () => {
		const metrics = summarizeProcessTree(parseProcessTable(TABLE), 100);
		expect(metrics).toEqual({
			processCount: 5,
			cpuPercent: 110.3,
			rssBytes: (3000 + 51200 + 2048 + 1024 + 4096) * 1024,
			topCommand: "node",
		});
	});

	it("names the busiest process when every process is a shell", () => {
		const rows = parseProcessTable(["  10 1 10 0.1 100 /bin/bash", "  11 10 10 0.3 100 sh"].join("\n"));
		expect(summarizeProcessTree(rows, 10)?.topCommand).toBe("sh");
	});

	it("returns undefined when the root and its group are gone", () => {
		expect(summarizeProcessTree(parseProcessTable(TABLE), 4242)).toBeUndefined();
	});

	it.skipIf(process.platform === "win32")("samples a live process group and nothing after it exits", async () => {
		const child = spawn("/bin/sh", ["-c", "sleep 30 & sleep 30 & wait"], { detached: true, stdio: "ignore" });
		const pid = child.pid;
		if (!pid) throw new Error("spawn failed");
		try {
			let metrics = await sampleProcessTree(pid);
			for (let attempt = 0; attempt < 50 && (metrics?.processCount ?? 0) < 3; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				metrics = await sampleProcessTree(pid);
			}
			expect(metrics?.processCount).toBe(3);
			expect(metrics?.topCommand).toBe("sleep");
			expect(metrics?.rssBytes).toBeGreaterThan(0);
		} finally {
			killProcessTree(pid);
		}
		await new Promise<void>((resolve) => child.once("exit", () => resolve()));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(await sampleProcessTree(pid)).toBeUndefined();
	});
});
