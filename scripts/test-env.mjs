// Vitest globalSetup of every package config: a test run gets an empty temporary HOME.
//
// Tests run pi's own code, which keeps sessions, settings and credentials under HOME. Only ./test.sh replaced HOME,
// so a test started directly wrote into the real ~/.pi/agent (agent-session-runtime.test.ts left its session files
// there). Vitest starts its workers after globalSetup, so they and the processes they spawn inherit this environment.
// Under ./test.sh the directory nests inside the script's throwaway TMPDIR: one code path, and no marker of an
// "already isolated" run that a caller could set by accident.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Inherited overrides that take precedence over HOME for pi's data and for tools the tests spawn (git).
const DATA_DIR_OVERRIDES = [
	"PI_CODING_AGENT_DIR",
	"PI_CODING_AGENT_SESSION_DIR",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
];

export default function setup() {
	// The only way out, for a run that needs the real home by design: an e2e test whose credentials live there
	// (packages/ai/test/oauth.ts reads and refreshes ~/.pi/agent/auth.json, AWS_PROFILE reads ~/.aws, Vertex reads
	// gcloud's application default credentials).
	if (process.env.PI_TEST_REAL_HOME === "1") return;
	const home = mkdtempSync(join(tmpdir(), "pi-test-home-"));
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	for (const name of DATA_DIR_OVERRIDES) delete process.env[name];
	return () => rmSync(home, { recursive: true, force: true });
}
