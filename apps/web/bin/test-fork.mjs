#!/usr/bin/env node
// `npm test`, and one file with `node bin/test-fork.mjs lib/some.test.mjs`: `node --test` in a temporary HOME, on the
// packages of the checkout holding this apps/web. Arguments go to `node --test` as they are.
//
// The tests run pi's code, which keeps sessions, settings and credentials under HOME: in the caller's home they create
// ~/.pi/agent/auth.json and list the caller's sessions, so their results depend on what that home holds. An agent
// shell also preloads, through NODE_OPTIONS, the source resolver of the checkout its pi runs from, which sends the
// tests' pi imports to that checkout. `node --test` runs each file in a child process that inherits this environment,
// so one home made here covers the run and is removed when it ends.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Inherited overrides that take precedence over HOME: lib/skill-lock.ts reads XDG_STATE_HOME, git XDG_CONFIG_HOME.
const XDG_HOMES = new Set(["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]);

// NODE_OPTIONS flags that load a module into every Node process: any of them can decide what an import resolves to.
const PRELOAD_FLAGS = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader"]);

/** Splits NODE_OPTIONS into its preload flags and the rest (`--max-old-space-size`), each word as written. */
function splitPreloads(nodeOptions) {
  // Node splits NODE_OPTIONS at spaces outside double quotes.
  const words = nodeOptions.match(/(?:"(?:\\.|[^"\\])*"|[^\s"])+/g) ?? [];
  const kept = [];
  const preloads = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index].replaceAll('"', "");
    const flag = word.split("=", 1)[0];
    if (!PRELOAD_FLAGS.has(flag)) kept.push(words[index]);
    // `--import=<module>` is one word, `--import <module>` two.
    else preloads.push(flag === word ? `${words[index]} ${words[++index] ?? ""}` : words[index]);
  }
  return { kept: kept.join(" "), preloads };
}

const home = mkdtempSync(join(tmpdir(), "pi-web-test-home-"));
const env = { ...process.env, HOME: home, USERPROFILE: home };
for (const name of Object.keys(env)) {
  // Every PI_* variable: PI_CODING_AGENT_DIR and PI_CODING_AGENT_SESSION_DIR move pi's data out of HOME, PI_MONO_REPO
  // and PI_PACKAGE_DIR name another checkout, and a surrounding pi or pi-web session's PI_WEB_PASSWORD, PI_OFFLINE
  // and the like change what the code under test does. A test that needs one sets it itself.
  if (name.toUpperCase().startsWith("PI_") || XDG_HOMES.has(name)) delete env[name];
}
// The tests load the pi packages from their dist/ through the workspace links. A source resolver preloaded by the
// caller, even this checkout's own, sends part of the imports to packages/*/src: two copies of the SDK in one process.
// So every preload goes, where the packages' tests (scripts/test-env.mjs) drop only those from outside the checkout.
const { kept, preloads } = splitPreloads(env.NODE_OPTIONS ?? "");
if (kept) env.NODE_OPTIONS = kept;
else delete env.NODE_OPTIONS;
// Said aloud: a debugger that attaches through NODE_OPTIONS is dropped too.
if (preloads.length > 0) console.error(`test-fork: the tests run without ${preloads.join(" ")} (NODE_OPTIONS)`);
// As for the packages' tests: an agent shell exports FORCE_COLOR, and a test that reads a child's output then finds
// escape codes in it (lib/server-process.test.mjs prints its pid as a string for that reason).
delete env.FORCE_COLOR;

const args = ["--experimental-strip-types", "--test", ...process.argv.slice(2)];
const child = spawn(process.execPath, args, { stdio: "inherit", env });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  process.exit(signal ? 1 : code ?? 1);
});
