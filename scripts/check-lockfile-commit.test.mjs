import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-lockfile-commit.mjs", import.meta.url));

/** Creates a git repository with `before` committed as package-lock.json and `after` staged. */
async function setupLockfileRepo(t, before, after) {
	const root = await mkdtemp(join(tmpdir(), "pi-lockfile-check-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const env = {
		...process.env,
		PI_ALLOW_LOCKFILE_CHANGE: "",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	};
	const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
	git("init", "--quiet", "-b", "main");
	await writeFile(join(root, "package-lock.json"), JSON.stringify(before, null, 2));
	git("add", "--", "package-lock.json");
	git("commit", "--quiet", "-m", "initial lockfile");
	await writeFile(join(root, "package-lock.json"), JSON.stringify(after, null, 2));
	git("add", "--", "package-lock.json");
	return (extraEnv = {}) =>
		spawnSync(process.execPath, [script], {
			cwd: root,
			env: { ...env, ...extraEnv },
			encoding: "utf8",
		});
}

test("allows workspace metadata-only changes under packages/", async (t) => {
	const run = await setupLockfileRepo(
		t,
		{ packages: { "packages/ai": { name: "@pi/ai", version: "1.0.0" } } },
		{ packages: { "packages/ai": { name: "@pi/ai", version: "1.0.1" } } },
	);
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stderr, /only updates workspace package metadata/);
});

test("allows workspace metadata-only changes under apps/", async (t) => {
	const run = await setupLockfileRepo(
		t,
		{ packages: { "apps/web": { name: "web", version: "1.0.0" } } },
		{ packages: { "apps/web": { name: "web", version: "2.0.0" } } },
	);
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stderr, /only updates workspace package metadata/);
});

test("rejects nested node_modules changes under apps/ unless PI_ALLOW_LOCKFILE_CHANGE is set", async (t) => {
	const run = await setupLockfileRepo(
		t,
		{ packages: { "apps/web/node_modules/foo": { version: "1.0.0" } } },
		{ packages: { "apps/web/node_modules/foo": { version: "2.0.0" } } },
	);
	const blocked = run();
	assert.equal(blocked.status, 1);
	assert.match(blocked.stderr, /changed foo 1\.0\.0 -> 2\.0\.0/);

	const allowed = run({ PI_ALLOW_LOCKFILE_CHANGE: "1" });
	assert.equal(allowed.status, 0, allowed.stderr);
	assert.match(allowed.stderr, /PI_ALLOW_LOCKFILE_CHANGE is set, allowing commit/);
});

test("rejects nested node_modules changes under packages/ unless PI_ALLOW_LOCKFILE_CHANGE is set", async (t) => {
	const run = await setupLockfileRepo(
		t,
		{ packages: { "packages/ai/node_modules/bar": { version: "1.0.0" } } },
		{ packages: { "packages/ai/node_modules/bar": { version: "2.0.0" } } },
	);
	const blocked = run();
	assert.equal(blocked.status, 1);
	assert.match(blocked.stderr, /changed bar 1\.0\.0 -> 2\.0\.0/);

	const allowed = run({ PI_ALLOW_LOCKFILE_CHANGE: "1" });
	assert.equal(allowed.status, 0, allowed.stderr);
	assert.match(allowed.stderr, /PI_ALLOW_LOCKFILE_CHANGE is set, allowing commit/);
});

test("rejects root node_modules changes unless PI_ALLOW_LOCKFILE_CHANGE is set", async (t) => {
	const run = await setupLockfileRepo(
		t,
		{ packages: { "node_modules/foo": { version: "1.0.0" } } },
		{ packages: { "node_modules/foo": { version: "2.0.0" } } },
	);
	const blocked = run();
	assert.equal(blocked.status, 1);
	assert.match(blocked.stderr, /changed foo 1\.0\.0 -> 2\.0\.0/);

	const allowed = run({ PI_ALLOW_LOCKFILE_CHANGE: "1" });
	assert.equal(allowed.status, 0, allowed.stderr);
	assert.match(allowed.stderr, /PI_ALLOW_LOCKFILE_CHANGE is set, allowing commit/);
});
