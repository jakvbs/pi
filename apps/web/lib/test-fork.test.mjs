import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The Gate of bin/test-fork.mjs: pi-web's test command, whatever package.json holds, must not reach the home, the pi
// variables or the Node preloads of the shell that starts it. It fails when the `test` script goes back to a bare
// `node --test` (an upstream import resolved to upstream's line) and when the runner stops isolating.

const appDir = fileURLToPath(new URL("..", import.meta.url));
const checkout = realpathSync(join(appDir, "..", ".."));
const { scripts } = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
// `npm test` without its quoted file patterns: the probe takes the place of the tests. With a pattern left, the
// command below would run every test, this file among them, without end.
const testCommand = scripts.test.replace(/\s+"[^"]*"/g, "");
assert.notEqual(testCommand, scripts.test, "the test script names its files as quoted patterns");
assert.doesNotMatch(testCommand, /\*/, "a file pattern is left in the test command");

/**
 * Starts pi-web's test command on the probe, from a shell that stands for an agent's: a home of its own, pi's data
 * directory overrides, a surrounding session's `PI_*` variables, FORCE_COLOR and NODE_OPTIONS preloading another
 * checkout's source resolver.
 */
function runProbe(t, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-test-fork-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const startHome = join(dir, "home");
  const otherCheckout = join(dir, "other checkout");
  mkdirSync(startHome);
  mkdirSync(otherCheckout);
  const resolver = join(otherCheckout, "source-resolver.mjs");
  writeFileSync(resolver, `
    import { registerHooks } from "node:module";
    (globalThis.webTestProbePreloads ??= []).push("import");
    registerHooks({
      resolve: (specifier, context, nextResolve) => specifier.startsWith("@earendil-works/")
        ? { url: import.meta.url, shortCircuit: true }
        : nextResolve(specifier, context),
    });
  `);
  const required = join(otherCheckout, "required.cjs");
  writeFileSync(required, `(globalThis.webTestProbePreloads ??= []).push("require");`);
  const report = join(dir, "report.json");
  const resolverUrl = pathToFileURL(resolver).href;
  // This file runs under `node --test`, whose mark on the environment makes a nested `node --test` run no file.
  const shellEnv = { ...process.env };
  delete shellEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(`${testCommand} bin/test-fork-probe.mjs`, {
    cwd: appDir,
    shell: true,
    encoding: "utf8",
    env: {
      ...shellEnv,
      HOME: startHome,
      USERPROFILE: startHome,
      PI_CODING_AGENT_DIR: join(startHome, ".pi", "agent"),
      PI_CODING_AGENT_SESSION_DIR: join(startHome, "sessions"),
      XDG_CONFIG_HOME: join(startHome, ".config"),
      XDG_CACHE_HOME: join(startHome, ".cache"),
      XDG_DATA_HOME: join(startHome, ".local", "share"),
      XDG_STATE_HOME: join(startHome, ".local", "state"),
      PI_MONO_REPO: otherCheckout,
      PI_SESSION_ID: "a-surrounding-session",
      PI_WEB_PASSWORD: "a-surrounding-server",
      PI_OFFLINE: "1",
      FORCE_COLOR: "1",
      // Both spellings of a preload, `=` and a space, and a quoted path.
      NODE_OPTIONS: [
        `--import=${resolverUrl}`,
        "--max-old-space-size=4096",
        `--import ${resolverUrl}`,
        `--require "${required}"`,
        "--enable-source-maps",
        `-r "${required}"`,
      ].join(" "),
      WEB_TEST_PROBE_START_HOME: startHome,
      WEB_TEST_PROBE_REPORT: report,
      ...extraEnv,
    },
  });
  assert.ok(existsSync(report), `the probe did not run:\n${result.stdout}\n${result.stderr}`);
  return { result, startHome, seen: JSON.parse(readFileSync(report, "utf8")) };
}

test("a pi-web test run cannot reach the home, the pi variables or the preloads it was started with", (t) => {
  const { result, startHome, seen } = runProbe(t);

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.notEqual(seen.homedir, startHome);
  assert.match(basename(seen.homedir), /^pi-web-test-home-/);
  assert.equal(seen.childHomedir, seen.homedir);
  assert.deepEqual(seen.variablesPointingAtStartHome, []);
  assert.deepEqual(seen.piVariables, []);
  assert.deepEqual(seen.preloads, []);
  assert.equal(seen.nodeOptions, "--max-old-space-size=4096 --enable-source-maps");
  assert.equal(seen.forceColor, null);
  assert.match(result.stderr, /test-fork: the tests run without --import=\S+source-resolver\.mjs /);
  const piPackage = realpathSync(fileURLToPath(seen.piPackage));
  assert.ok(
    piPackage.startsWith(join(checkout, "packages", "coding-agent", "dist") + sep),
    `the tests load ${piPackage}, not the built package of ${checkout}`,
  );
  assert.deepEqual(readdirSync(startHome), []);
  assert.equal(existsSync(seen.homedir), false, "the temporary home is removed when the run ends");
});

test("a failing test fails the test command, and the temporary home is still removed", (t) => {
  const { result, seen } = runProbe(t, { WEB_TEST_PROBE_FAIL: "1" });

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /failing on request/);
  assert.equal(existsSync(seen.homedir), false);
});
