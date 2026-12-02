import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./fork-deleted.mjs", import.meta.url));

// Stands in for `npm install --package-lock-only`: the lockfile it writes names the lockfile it started from, the
// root package.json version and its own arguments. With FAKE_NPM_FAILS it fails after writing half a lockfile.
const fakeNpm = `import { readFileSync, writeFileSync } from "node:fs";
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
if (process.env.FAKE_NPM_FAILS) {
	writeFileSync("package-lock.json", "half written");
	console.error("npm error network request failed");
	process.exit(1);
}
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
writeFileSync("package-lock.json", JSON.stringify({ from: lock.from, version, args: process.argv.slice(2).join(" ") }));
`;
const regenerated = (from, version) => JSON.stringify({ from, version, args: "install --package-lock-only --ignore-scripts" });

/** Creates a git repository holding `files` in one commit and returns helpers to change it and run the script. */
async function setup(t, files) {
	const dir = await mkdtemp(join(tmpdir(), "pi-fork-deleted-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	// `npm` on PATH is the stand-in, so no test reaches the registry.
	const bin = await mkdtemp(join(tmpdir(), "pi-fork-deleted-bin-"));
	t.after(() => rm(bin, { recursive: true, force: true }));
	await writeFile(join(bin, "npm.mjs"), fakeNpm);
	await writeFile(join(bin, "npm"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "npm.mjs")}" "$@"\n`, { mode: 0o755 });
	// The user's global config (hooks, signing) must not reach the throwaway repository.
	const env = {
		...process.env,
		HOME: dir,
		PATH: `${bin}${delimiter}${process.env.PATH}`,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	};
	const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
	// A `null` content deletes the file.
	const write = async (entries) => {
		for (const [path, content] of Object.entries(entries)) {
			if (content === null) {
				await rm(join(dir, path));
			} else {
				await mkdir(dirname(join(dir, path)), { recursive: true });
				await writeFile(join(dir, path), content);
			}
		}
		git("add", "--", ...Object.keys(entries));
	};
	const read = (path) => readFile(join(dir, path), "utf8");
	git("init", "--quiet", "-b", "main");
	await write(files);
	git("commit", "--quiet", "-m", "initial");
	const run = (command, extra = {}) =>
		spawnSync(process.execPath, [script, command], { cwd: dir, env: { ...env, ...extra }, encoding: "utf8" });
	return { env, git, write, read, run };
}

/** Like `setup`, then leaves `git merge --no-commit upstream` in progress on `main`, where each side changed `base`. */
async function merging(t, base, upstream, fork) {
	const repo = await setup(t, base);
	repo.git("switch", "--quiet", "-c", "upstream");
	await repo.write(upstream);
	repo.git("commit", "--quiet", "-m", "upstream change");
	repo.git("switch", "--quiet", "main");
	await repo.write(fork);
	repo.git("commit", "--quiet", "-m", "fork change");
	// Exit status 1 with conflicts.
	spawnSync("git", ["merge", "--no-commit", "--no-ff", "upstream"], { cwd: repo.git("rev-parse", "--show-toplevel"), env: repo.env });
	return repo;
}

test("check passes when no tracked file matches and lists every match otherwise", async (t) => {
	const { git, write, run } = await setup(t, {
		"fork-deleted.txt": "# upstream paths the fork deleted\npackages/gone\nscripts/*.sh\n.github\n!.github/workflows/ci.yml\n",
		"packages/kept/index.ts": "kept\n",
		"scripts/nested/run.sh": "nested\n",
		".github/workflows/ci.yml": "ci\n",
	});
	const clean = run("check");
	assert.equal(clean.status, 0, clean.stderr);

	await write({
		"packages/gone/src/index.ts": "back\n",
		"scripts/release.sh": "release\n",
		".github/workflows/nix.yml": "nix\n",
		".github/ISSUE_TEMPLATE/bug.md": "bug\n",
	});
	git("commit", "--quiet", "-m", "upstream adds");
	const failed = run("check");
	assert.equal(failed.status, 1);
	assert.match(failed.stderr, /packages\/gone\/src\/index\.ts/);
	assert.match(failed.stderr, /scripts\/release\.sh/);
	assert.match(failed.stderr, /\.github\/workflows\/nix\.yml/);
	assert.match(failed.stderr, /\.github\/ISSUE_TEMPLATE\/bug\.md/);
	// `*` stays within a directory and `!` keeps a file.
	assert.doesNotMatch(failed.stderr, /nested\/run\.sh|ci\.yml|kept/);
});

test("check applies an UPSTREAM exclude key under that UPSTREAM's directory", async (t) => {
	const { run } = await setup(t, {
		"apps/web/UPSTREAM": "[upstream]\n\turl = https://example.com/web\n\tbranch = main\n\tcommit = 0\n\texclude = demo\n",
		"apps/web/demo/page.ts": "page\n",
		"apps/web/app/demo/page.ts": "kept\n",
		"extensions/ext/UPSTREAM": "[upstream]\n\turl = https://example.com/ext\n\tbranch = main\n\tcommit = 0\n",
		"extensions/ext/demo/page.ts": "kept\n",
	});
	const result = run("check");
	assert.equal(result.status, 1);
	assert.equal(result.stderr.split("\n")[1], "  apps/web/demo/page.ts");
	assert.doesNotMatch(result.stderr, /app\/demo|extensions\/ext/);
});

test("check passes when there is nothing to match", async (t) => {
	const { run } = await setup(t, { "fork-deleted.txt": "!kept.txt\n", "kept.txt": "kept\n" });
	const result = run("check");
	assert.equal(result.status, 0, result.stderr);
});

test("resolve removes modify/delete conflicts and new upstream files of deleted paths after a merge", async (t) => {
	const { git, write, run } = await setup(t, {
		"fork-deleted.txt": "packages/gone\n",
		"packages/gone/index.ts": "one\n",
		"packages/gone/CHANGELOG.md": "one\n",
		"packages/kept/index.ts": "one\n",
	});
	git("switch", "--quiet", "-c", "upstream");
	await write({
		"packages/gone/index.ts": "two\n",
		"packages/gone/CHANGELOG.md": "two\n",
		"packages/gone/new.ts": "new\n",
		"packages/kept/index.ts": "two\n",
	});
	git("commit", "--quiet", "-m", "upstream change");
	git("switch", "--quiet", "main");
	git("rm", "--quiet", "-r", "packages/gone");
	git("commit", "--quiet", "-m", "fork deletes gone");

	const merge = spawnSync("git", ["merge", "--no-commit", "upstream"], { cwd: git("rev-parse", "--show-toplevel") });
	assert.equal(merge.status, 1);
	assert.match(git("status", "--porcelain"), /^DU packages\/gone\/index\.ts$/m);

	const resolved = run("resolve");
	assert.equal(resolved.status, 0, resolved.stderr);
	assert.match(resolved.stdout, /Removed 3 fork-deleted file\(s\)/);
	assert.equal(git("ls-files", "--unmerged"), "");
	assert.equal(git("ls-files", "packages"), "packages/kept/index.ts");
	assert.equal(run("check").status, 0);
	git("commit", "--quiet", "--no-edit");
	assert.equal(git("status", "--porcelain"), "");
});

test("resolve takes upstream's side of a packages/*/CHANGELOG.md both sides changed", async (t) => {
	const { git, read, run } = await merging(
		t,
		{
			"CHANGELOG.md": "base\n",
			"packages/both/CHANGELOG.md": "base\n",
			"packages/clean/CHANGELOG.md": "base\n",
			"packages/dropped/CHANGELOG.md": "base\n",
		},
		{
			"CHANGELOG.md": "upstream\n",
			"packages/both/CHANGELOG.md": "upstream\n",
			"packages/added/CHANGELOG.md": "upstream\n",
			"packages/clean/CHANGELOG.md": "upstream\n",
			"packages/dropped/CHANGELOG.md": null,
		},
		{
			"CHANGELOG.md": "fork\n",
			"packages/both/CHANGELOG.md": "fork\n",
			"packages/added/CHANGELOG.md": "fork\n",
			"packages/dropped/CHANGELOG.md": "fork\n",
		},
	);
	assert.match(git("status", "--porcelain"), /^UU packages\/both\/CHANGELOG\.md$/m);
	assert.match(git("status", "--porcelain"), /^AA packages\/added\/CHANGELOG\.md$/m);

	const resolved = run("resolve");
	assert.equal(resolved.status, 0, resolved.stderr);
	assert.match(resolved.stdout, /packages\/added\/CHANGELOG\.md\n {2}packages\/both\/CHANGELOG\.md/);
	assert.equal(await read("packages/both/CHANGELOG.md"), "upstream\n");
	assert.equal(await read("packages/added/CHANGELOG.md"), "upstream\n");
	assert.equal(git("diff", "--cached", "--name-only", "upstream", "--", "packages/both", "packages/added", "packages/clean"), "");
	// A CHANGELOG outside packages/* and one that upstream deleted stay for whoever resolves the merge.
	assert.equal(git("diff", "--name-only", "--diff-filter=U"), "CHANGELOG.md\npackages/dropped/CHANGELOG.md");
});

test("resolve regenerates a conflicted package-lock.json from the fork's side", async (t) => {
	const { git, read, run } = await merging(
		t,
		{ "package.json": '{"version":"1"}\n', "package-lock.json": '{"from":"base"}\n' },
		{ "package.json": '{"version":"2"}\n', "package-lock.json": '{"from":"upstream"}\n' },
		{ "package-lock.json": '{"from":"fork"}\n' },
	);
	assert.equal(git("status", "--porcelain"), "UU package-lock.json\nM  package.json");

	const resolved = run("resolve");
	assert.equal(resolved.status, 0, resolved.stderr);
	assert.match(resolved.stdout, /PI_ALLOW_LOCKFILE_CHANGE=1/);
	assert.equal(await read("package-lock.json"), regenerated("fork", "2"));
	assert.equal(git("status", "--porcelain"), "M  package-lock.json\nM  package.json");

	const again = run("resolve");
	assert.equal(again.status, 0, again.stderr);
	assert.equal(again.stdout, "Nothing to resolve.\n");
	assert.equal(git("status", "--porcelain"), "M  package-lock.json\nM  package.json");
});

test("resolve leaves the lockfile unmerged while a package.json is unmerged and regenerates it on the next run", async (t) => {
	const { git, write, read, run } = await merging(
		t,
		{
			"package.json": '{"version":"1"}\n',
			"package-lock.json": '{"from":"base"}\n',
			"packages/kept/package.json": '{"version":"1"}\n',
			"apps/web/package.json": '{"version":"1"}\n',
		},
		{
			"package.json": '{"version":"2"}\n',
			"package-lock.json": '{"from":"upstream"}\n',
			"packages/kept/package.json": '{"version":"2"}\n',
			"apps/web/package.json": '{"version":"2"}\n',
		},
		{
			"package.json": '{"version":"1-fork"}\n',
			"package-lock.json": '{"from":"fork"}\n',
			"packages/kept/package.json": '{"version":"1-fork"}\n',
			"apps/web/package.json": '{"version":"1-fork"}\n',
		},
	);

	const deferred = run("resolve");
	assert.equal(deferred.status, 0, deferred.stderr);
	assert.match(deferred.stdout, /\n {2}apps\/web\/package\.json\n {2}package\.json\n {2}packages\/kept\/package\.json\n/);
	assert.match(deferred.stdout, /fork-deleted\.mjs resolve again/);
	assert.match(git("status", "--porcelain"), /^UU package-lock\.json$/m);
	assert.match(await read("package-lock.json"), /^<<<<<<< /);

	await write({ "package.json": '{"version":"3"}\n', "apps/web/package.json": '{"version":"3"}\n' });
	assert.match(run("resolve").stdout, /\n {2}packages\/kept\/package\.json\n/);
	assert.match(git("status", "--porcelain"), /^UU package-lock\.json$/m);

	await write({ "packages/kept/package.json": '{"version":"3"}\n' });
	const resolved = run("resolve");
	assert.equal(resolved.status, 0, resolved.stderr);
	assert.equal(await read("package-lock.json"), regenerated("fork", "3"));
	assert.equal(git("ls-files", "--unmerged"), "");
	assert.match(git("status", "--porcelain"), /^M {2}package-lock\.json$/m);
});

test("resolve fails and leaves the lockfile unmerged when npm fails", async (t) => {
	const { git, read, run } = await merging(
		t,
		{ "package.json": '{"version":"1"}\n', "package-lock.json": '{"from":"base"}\n', "packages/kept/CHANGELOG.md": "base\n" },
		{ "package.json": '{"version":"2"}\n', "package-lock.json": '{"from":"upstream"}\n', "packages/kept/CHANGELOG.md": "upstream\n" },
		{ "package-lock.json": '{"from":"fork"}\n', "packages/kept/CHANGELOG.md": "fork\n" },
	);
	const conflict = /^<<<<<<< .+\n\{"from":"fork"\}\n=======\n\{"from":"upstream"\}\n>>>>>>> .+\n$/;
	assert.match(await read("package-lock.json"), conflict);

	const failed = run("resolve", { FAKE_NPM_FAILS: "1" });
	assert.equal(failed.status, 1);
	assert.match(failed.stderr, /npm error network request failed/);
	assert.match(failed.stderr, /fork-deleted\.mjs resolve again/);
	// The conflict is back in place of npm's half-written file, and what resolved before npm ran stays staged.
	assert.equal(git("status", "--porcelain"), "UU package-lock.json\nM  package.json\nM  packages/kept/CHANGELOG.md");
	assert.match(await read("package-lock.json"), conflict);
	assert.equal(await read("packages/kept/CHANGELOG.md"), "upstream\n");

	const resolved = run("resolve");
	assert.equal(resolved.status, 0, resolved.stderr);
	assert.equal(await read("package-lock.json"), regenerated("fork", "2"));
	assert.equal(git("ls-files", "--unmerged"), "");
});

test("resolve refreshes a cleanly merged lockfile when the merge changed a package.json", async (t) => {
	const { git, read, run } = await merging(
		t,
		{ "package.json": '{"version":"1"}\n', "package-lock.json": '{"from":"base"}\n', "packages/kept/package.json": '{"version":"1"}\n' },
		{ "packages/kept/package.json": '{"version":"2"}\n' },
		{ "package-lock.json": '{"from":"fork"}\n' },
	);
	assert.equal(git("status", "--porcelain"), "M  packages/kept/package.json");

	const failed = run("resolve", { FAKE_NPM_FAILS: "1" });
	assert.equal(failed.status, 1);
	assert.match(failed.stderr, /npm error network request failed/);
	assert.equal(await read("package-lock.json"), '{"from":"fork"}\n');
	assert.equal(git("status", "--porcelain"), "M  packages/kept/package.json");

	const resolved = run("resolve");
	assert.equal(resolved.status, 0, resolved.stderr);
	assert.equal(await read("package-lock.json"), regenerated("fork", "1"));
	assert.equal(git("status", "--porcelain"), "M  package-lock.json\nM  packages/kept/package.json");
	assert.equal(run("resolve").stdout, "Nothing to resolve.\n");
});

test("resolve pins a workspace's dependencies on workspace packages to the versions the merge gave them", async (t) => {
	// Only the fork has apps/web. `local` is a workspace package too, but not named by version.
	const dependencies = (kept) => ({ "@pi/kept": kept, "left-pad": "1.0.0", local: "file:../../packages/local" });
	const web = (kept) =>
		`${JSON.stringify({ name: "web", version: "5.0.0", dependencies: dependencies(kept), devDependencies: { "@pi/kept": kept } }, null, 2)}\n`;
	const { git, read, run } = await merging(
		t,
		{
			"package.json": '{"version":"1"}\n',
			"package-lock.json": '{"from":"base"}\n',
			"packages/kept/package.json": '{\n\t"name": "@pi/kept",\n\t"version": "1.0.0"\n}\n',
			"packages/local/package.json": '{\n\t"name": "local",\n\t"version": "1.0.0",\n\t"dependencies": {\n\t\t"@pi/kept": "1.0.0"\n\t}\n}\n',
		},
		{
			"package-lock.json": '{"from":"upstream"}\n',
			"packages/kept/package.json": '{\n\t"name": "@pi/kept",\n\t"version": "2.0.0"\n}\n',
			"packages/local/package.json": '{\n\t"name": "local",\n\t"version": "2.0.0",\n\t"dependencies": {\n\t\t"@pi/kept": "2.0.0"\n\t}\n}\n',
		},
		{ "package-lock.json": '{"from":"fork"}\n', "apps/web/package.json": web("1.0.0") },
	);
	const merged = "UU package-lock.json\nM  packages/kept/package.json\nM  packages/local/package.json";
	assert.equal(git("status", "--porcelain"), merged);

	const resolved = run("resolve");
	assert.equal(resolved.status, 0, resolved.stderr);
	assert.match(resolved.stdout, /\n {2}apps\/web\/package\.json: @pi\/kept 1\.0\.0 -> 2\.0\.0\n {2}apps\/web\/package\.json: @pi\/kept 1\.0\.0 -> 2\.0\.0\nRegenerated /);
	assert.equal(await read("apps/web/package.json"), web("2.0.0"));
	assert.equal(await read("package-lock.json"), regenerated("fork", "1"));
	const settled = "M  apps/web/package.json\nM  package-lock.json\nM  packages/kept/package.json\nM  packages/local/package.json";
	assert.equal(git("status", "--porcelain"), settled);

	assert.equal(run("resolve").stdout, "Nothing to resolve.\n");
	assert.equal(git("status", "--porcelain"), settled);
});

test("resolve does nothing outside a merge and in a merge that leaves it nothing", async (t) => {
	const files = {
		"fork-deleted.txt": "packages/gone\n",
		"package.json": '{"version":"1"}\n',
		"package-lock.json": '{"from":"base"}\n',
		"packages/kept/CHANGELOG.md": "base\n",
		"packages/kept/index.ts": "base\n",
	};
	const outside = await setup(t, files);
	const idle = outside.run("resolve");
	assert.equal(idle.status, 0, idle.stderr);
	assert.equal(idle.stdout, "Nothing to resolve.\n");
	assert.equal(outside.git("status", "--porcelain"), "");

	// Upstream's lockfile and CHANGELOG merge cleanly, a conflict elsewhere is not the script's, and no package.json changed.
	const { git, read, run } = await merging(
		t,
		files,
		{ "package-lock.json": '{"from":"upstream"}\n', "packages/kept/CHANGELOG.md": "upstream\n", "packages/kept/index.ts": "upstream\n" },
		{ "packages/kept/index.ts": "fork\n" },
	);
	const status = git("status", "--porcelain");
	assert.match(status, /^UU packages\/kept\/index\.ts$/m);
	const merged = run("resolve");
	assert.equal(merged.status, 0, merged.stderr);
	assert.equal(merged.stdout, "Nothing to resolve.\n");
	assert.equal(git("status", "--porcelain"), status);
	assert.equal(await read("package-lock.json"), '{"from":"upstream"}\n');
});
