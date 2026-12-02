import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

// Run by scripts/test-home.test.mjs under each package's Vitest config. It does what a test of pi's code does (write
// under the home directory) and reports what a test worker and its child processes get.
test("report the home of a test worker", () => {
	const startHome = process.env.PI_TEST_HOME_PROBE_START_HOME;
	const printHome = ["-p", "require('node:os').homedir()"];
	writeFileSync(join(homedir(), "written-by-a-test"), "");
	writeFileSync(
		process.env.PI_TEST_HOME_PROBE_REPORT,
		JSON.stringify({
			homedir: homedir(),
			childHomedir: execFileSync(process.execPath, printHome, { encoding: "utf8" }).trim(),
			variablesPointingAtStartHome: Object.keys(process.env).filter(
				(name) => name !== "PI_TEST_HOME_PROBE_START_HOME" && process.env[name].startsWith(startHome),
			),
		}),
	);
});
