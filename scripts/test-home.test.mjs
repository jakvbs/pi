import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const vitestCli = join(root, "node_modules", "vitest", "dist", "cli.js");
const probeDir = join(root, "scripts", "test-home-probe");
const packagesDir = join(root, "packages");

const vitestPackages = readdirSync(packagesDir).filter((name) => {
	const manifest = join(packagesDir, name, "package.json");
	return existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).scripts?.test?.startsWith("vitest");
});

/**
 * Starts Vitest in a package the way a direct run does (its root as cwd, its own config), on a probe test instead of
 * the package's tests. The run starts with a home directory and data directory overrides that stand for the user's.
 */
function runProbe(t, name, extraEnv = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-test-home-gate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const startHome = join(dir, "home");
	mkdirSync(startHome);
	const report = join(dir, "report.json");
	const result = spawnSync(process.execPath, [vitestCli, "--run", "--dir", probeDir], {
		cwd: join(packagesDir, name),
		encoding: "utf8",
		env: {
			...process.env,
			HOME: startHome,
			USERPROFILE: startHome,
			PI_CODING_AGENT_DIR: join(startHome, ".pi", "agent"),
			PI_CODING_AGENT_SESSION_DIR: join(startHome, "sessions"),
			XDG_CONFIG_HOME: join(startHome, ".config"),
			XDG_CACHE_HOME: join(startHome, ".cache"),
			XDG_DATA_HOME: join(startHome, ".local", "share"),
			XDG_STATE_HOME: join(startHome, ".local", "state"),
			PI_TEST_HOME_PROBE_START_HOME: startHome,
			PI_TEST_HOME_PROBE_REPORT: report,
			...extraEnv,
		},
	});
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	return { startHome, seen: JSON.parse(readFileSync(report, "utf8")) };
}

test("the packages that run on Vitest are found", () => {
	assert.ok(vitestPackages.includes("coding-agent"), `found: ${vitestPackages.join(", ")}`);
});

for (const name of vitestPackages) {
	test(`a Vitest run in packages/${name} cannot reach the home it was started with`, (t) => {
		const { startHome, seen } = runProbe(t, name);

		assert.notEqual(seen.homedir, startHome);
		assert.match(basename(seen.homedir), /^pi-test-home-/);
		assert.equal(seen.childHomedir, seen.homedir);
		assert.deepEqual(seen.variablesPointingAtStartHome, []);
		assert.deepEqual(readdirSync(startHome), []);
		assert.equal(existsSync(seen.homedir), false, "the temporary home is removed when the run ends");
	});
}

test("PI_TEST_REAL_HOME=1 keeps the home the run was started with", (t) => {
	const { startHome, seen } = runProbe(t, "ai", { PI_TEST_REAL_HOME: "1" });

	assert.equal(seen.homedir, startHome);
	assert.deepEqual(readdirSync(startHome), ["written-by-a-test"]);
});
