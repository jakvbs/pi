import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

// Run by scripts/test-env.test.mjs under each package's Vitest config. It does what a test of pi's code does (write
// under the home directory, start a child process) and reports what a test worker and its child get.
const printChild = `JSON.stringify({
	pid: process.pid,
	homedir: require("node:os").homedir(),
	noLocalLlm: process.env.PI_NO_LOCAL_LLM,
	forceColor: process.env.FORCE_COLOR,
	nodeOptions: process.env.NODE_OPTIONS,
})`;

test("report the environment of a test worker", () => {
	const startHome = process.env.PI_TEST_ENV_PROBE_START_HOME;
	writeFileSync(join(homedir(), "written-by-a-test"), "");
	writeFileSync(
		process.env.PI_TEST_ENV_PROBE_REPORT,
		JSON.stringify({
			worker: {
				pid: process.pid,
				homedir: homedir(),
				noLocalLlm: process.env.PI_NO_LOCAL_LLM,
				forceColor: process.env.FORCE_COLOR,
				nodeOptions: process.env.NODE_OPTIONS,
			},
			child: JSON.parse(execFileSync(process.execPath, ["-p", printChild], { encoding: "utf8" })),
			variablesPointingAtStartHome: Object.keys(process.env).filter(
				(name) => name !== "PI_TEST_ENV_PROBE_START_HOME" && process.env[name].startsWith(startHome),
			),
		}),
	);
});
