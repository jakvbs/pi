import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, test } from "vitest";
import { getAgentDir } from "../src/config.ts";
import { SessionManager } from "../src/core/session-manager.ts";

// scripts/test-home.mjs (globalSetup in vitest.base.ts) gives the run a temporary HOME. Without it the tests of this
// package write into the real ~/.pi/agent: a session without an explicit session directory is stored under the
// default agent directory, whatever agentDir the test passed to the runtime.
test("the run has a temporary home, and pi stores its data inside it", () => {
	const home = homedir();
	expect(basename(home)).toMatch(/^pi-test-home-/);

	const agentDir = join(home, ".pi", "agent");
	expect(getAgentDir()).toBe(agentDir);
	const sessionDir = SessionManager.create(join(tmpdir(), "pi-test-home-project")).getSessionDir();
	expect(dirname(sessionDir)).toBe(join(agentDir, "sessions"));
});
