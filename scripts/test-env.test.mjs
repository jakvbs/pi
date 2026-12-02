import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withoutForeignPreloads } from "./test-env.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const vitestCli = join(root, "node_modules", "vitest", "dist", "cli.js");
const probeDir = join(root, "scripts", "test-env-probe");
const preload = join(probeDir, "preload.mjs");
const packagesDir = join(root, "packages");

const vitestPackages = readdirSync(packagesDir).filter((name) => {
	const manifest = join(packagesDir, name, "package.json");
	return existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).scripts?.test?.startsWith("vitest");
});

// What the runs below decide themselves, whatever shell (an agent's, ./test.sh) started this file.
const CONTROLLED = ["PI_NO_LOCAL_LLM", "PI_TEST_LOCAL_LLM", "PI_TEST_REAL_HOME", "FORCE_COLOR", "NODE_OPTIONS"];
const callerEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !CONTROLLED.includes(name)));

/**
 * Starts Vitest in a package the way a direct run does (its root as cwd, its own config), on a probe test instead of
 * the package's tests. The run starts with a home directory and data directory overrides that stand for the user's,
 * and with what `env(dir)` adds. Returns what the probe saw, what the run left behind and which processes loaded the
 * preload.
 */
function runProbe(name, env = () => ({})) {
	const dir = mkdtempSync(join(tmpdir(), "pi-test-env-gate-"));
	try {
		const startHome = join(dir, "home");
		mkdirSync(startHome);
		const report = join(dir, "report.json");
		const preloads = join(dir, "preloads");
		writeFileSync(preloads, "");
		const result = spawnSync(process.execPath, [vitestCli, "--run", "--dir", probeDir], {
			cwd: join(packagesDir, name),
			encoding: "utf8",
			env: {
				...callerEnv,
				HOME: startHome,
				USERPROFILE: startHome,
				PI_CODING_AGENT_DIR: join(startHome, ".pi", "agent"),
				PI_CODING_AGENT_SESSION_DIR: join(startHome, "sessions"),
				XDG_CONFIG_HOME: join(startHome, ".config"),
				XDG_CACHE_HOME: join(startHome, ".cache"),
				XDG_DATA_HOME: join(startHome, ".local", "share"),
				XDG_STATE_HOME: join(startHome, ".local", "state"),
				PI_TEST_ENV_PROBE_START_HOME: startHome,
				PI_TEST_ENV_PROBE_REPORT: report,
				PI_TEST_ENV_PROBE_PRELOADS: preloads,
				...env(dir),
			},
		});
		assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
		const seen = JSON.parse(readFileSync(report, "utf8"));
		return {
			...seen,
			startHome,
			writtenToStartHome: readdirSync(startHome),
			workerHomeLeftBehind: existsSync(seen.worker.homedir),
			vitestPid: result.pid,
			preloadedInto: readFileSync(preloads, "utf8").split("\n").filter(Boolean).map(Number),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The shell of an agent in a pi session: it forces colour and preloads the source resolver of another checkout. */
function agentShell(dir) {
	const otherCheckout = join(dir, "other-checkout");
	mkdirSync(otherCheckout);
	copyFileSync(preload, join(otherCheckout, "source-resolver.mjs"));
	const foreignPreload = pathToFileURL(join(otherCheckout, "source-resolver.mjs")).href;
	return {
		FORCE_COLOR: "1",
		NODE_OPTIONS: `--import=${foreignPreload} --max-old-space-size=4096 --enable-source-maps`,
	};
}

test("the packages that run on Vitest are found", () => {
	assert.ok(vitestPackages.includes("coding-agent"), `found: ${vitestPackages.join(", ")}`);
});

for (const name of vitestPackages) {
	describe(`a Vitest run in packages/${name}, started from an agent's shell`, () => {
		let seen;
		before(() => {
			seen = runProbe(name, agentShell);
		});

		test("cannot reach the home it was started with", () => {
			assert.notEqual(seen.worker.homedir, seen.startHome);
			assert.match(basename(seen.worker.homedir), /^pi-test-home-/);
			assert.equal(seen.child.homedir, seen.worker.homedir);
			assert.deepEqual(seen.variablesPointingAtStartHome, []);
			assert.deepEqual(seen.writtenToStartHome, []);
			assert.equal(seen.workerHomeLeftBehind, false, "the temporary home is removed when the run ends");
		});

		test("keeps local model servers off", () => {
			assert.equal(seen.worker.noLocalLlm, "1");
			assert.equal(seen.child.noLocalLlm, "1");
		});

		test("does not force colour", () => {
			assert.equal(seen.worker.forceColor, undefined);
			assert.equal(seen.child.forceColor, undefined);
		});

		test("does not preload the other checkout's module, and keeps the other Node options", () => {
			assert.deepEqual(seen.preloadedInto, [seen.vitestPid], "only Vitest's main process, started by the caller");
			assert.equal(seen.worker.nodeOptions, "--max-old-space-size=4096 --enable-source-maps");
			assert.equal(seen.child.nodeOptions, seen.worker.nodeOptions);
		});
	});
}

test("PI_TEST_REAL_HOME=1 keeps the home the run was started with, and the other protections", () => {
	const seen = runProbe("ai", () => ({ PI_TEST_REAL_HOME: "1", FORCE_COLOR: "1" }));

	assert.equal(seen.worker.homedir, seen.startHome);
	assert.deepEqual(seen.writtenToStartHome, ["written-by-a-test"]);
	assert.equal(seen.worker.noLocalLlm, "1");
	assert.equal(seen.worker.forceColor, undefined);
});

test("PI_TEST_LOCAL_LLM=1 leaves local model servers on", () => {
	const seen = runProbe("ai", () => ({ PI_TEST_LOCAL_LLM: "1" }));

	assert.equal(seen.worker.noLocalLlm, undefined);
	assert.equal(seen.child.noLocalLlm, undefined);
});

test("PI_NO_LOCAL_LLM of the caller (./test.sh) wins over PI_TEST_LOCAL_LLM=1", () => {
	const seen = runProbe("ai", () => ({ PI_TEST_LOCAL_LLM: "1", PI_NO_LOCAL_LLM: "1" }));

	assert.equal(seen.worker.noLocalLlm, "1");
	assert.equal(seen.child.noLocalLlm, "1");
});

test("a preload from inside the checkout reaches the worker and its child", () => {
	const nodeOptions = `--import=${pathToFileURL(preload).href}`;
	const seen = runProbe("ai", () => ({ NODE_OPTIONS: nodeOptions }));

	assert.deepEqual(seen.preloadedInto.sort(), [seen.vitestPid, seen.worker.pid, seen.child.pid].sort());
	assert.equal(seen.worker.nodeOptions, nodeOptions);
});

describe("withoutForeignPreloads", () => {
	const strip = (nodeOptions) => withoutForeignPreloads(nodeOptions, "/checkout", "/checkout/packages/ai");

	test("drops a preload of a file outside the checkout, in every form Node accepts", () => {
		assert.deepEqual(strip("--import=file:///other/resolver.ts --max-old-space-size=65536 --enable-source-maps"), {
			kept: "--max-old-space-size=65536 --enable-source-maps",
			dropped: ["--import=file:///other/resolver.ts"],
		});
		const dropped = [
			"--import file:///other/a.mjs",
			"--require /other/b.cjs",
			"-r ../../../other/c.cjs",
			"--loader=/other/d.mjs",
			"--experimental-loader /other/e.mjs",
		];
		assert.deepEqual(strip(`${dropped.join("  ")} --no-warnings`), { kept: "--no-warnings", dropped });
	});

	test("keeps a preload of a file inside the checkout, of a package, and of a data: URL", () => {
		const nodeOptions = [
			"--import=file:///checkout/packages/coding-agent/src/experimental/source-resolver.ts",
			"--require ./setup.cjs",
			"-r ../../scripts/x.cjs",
			"--import tsx",
			"--import=data:text/javascript,1",
		].join(" ");
		assert.deepEqual(strip(nodeOptions), { kept: nodeOptions, dropped: [] });
	});

	test("reads quoted values like Node, and keeps the others as written", () => {
		assert.deepEqual(strip('--require "/other dir/x.cjs" --title "a b" --import="/other dir/\\"y\\".mjs"'), {
			kept: '--title "a b"',
			dropped: ['--require "/other dir/x.cjs"', '--import="/other dir/\\"y\\".mjs"'],
		});
	});
});
