// Run by lib/test-fork.test.mjs through pi-web's test command, in place of the tests. It does what a test of pi's code
// does (write under the home directory) and reports what a test process and its child processes get.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("report what a pi-web test process gets", () => {
  const startHome = process.env.WEB_TEST_PROBE_START_HOME;
  const printHome = ["-p", "require('node:os').homedir()"];
  writeFileSync(join(homedir(), "written-by-a-test"), "");
  writeFileSync(
    process.env.WEB_TEST_PROBE_REPORT,
    JSON.stringify({
      homedir: homedir(),
      childHomedir: execFileSync(process.execPath, printHome, { encoding: "utf8" }).trim(),
      variablesPointingAtStartHome: Object.keys(process.env).filter(
        (name) => name !== "WEB_TEST_PROBE_START_HOME" && process.env[name].startsWith(startHome),
      ),
      piVariables: Object.keys(process.env).filter((name) => name.startsWith("PI_")),
      nodeOptions: process.env.NODE_OPTIONS ?? "",
      forceColor: process.env.FORCE_COLOR ?? null,
      preloads: globalThis.webTestProbePreloads ?? [],
      piPackage: import.meta.resolve("@earendil-works/pi-coding-agent"),
    }),
  );
  if (process.env.WEB_TEST_PROBE_FAIL === "1") throw new Error("failing on request");
});
