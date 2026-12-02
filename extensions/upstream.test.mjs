import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./upstream.mjs", import.meta.url));
// The check the repository's pre-commit hook runs first; the throwaway forks with a lockfile run it as their hook.
const lockfileCheck = fileURLToPath(new URL("../scripts/check-lockfile-commit.mjs", import.meta.url));

// Stands in for `npm install --package-lock-only`: it logs its arguments, and the lockfile it writes names the
// lockfile it started from and what apps/web/package.json says. With FAKE_NPM_FAILS it fails after writing half a
// lockfile.
const fakeNpm = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync(process.env.FAKE_NPM_CALLS, process.argv.slice(2).join(" ") + "\\n");
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
if (process.env.FAKE_NPM_FAILS) {
	writeFileSync("package-lock.json", "half written");
	console.error("npm error network request failed");
	process.exit(1);
}
const { version, dependencies } = JSON.parse(readFileSync("apps/web/package.json", "utf8"));
writeFileSync(
	"package-lock.json",
	JSON.stringify({ from: lock.from, packages: { "apps/web": { version, dependencies }, "node_modules/left-pad": { version } } }),
);
`;
const installed = "install --package-lock-only --ignore-scripts\n";
const allow = { PI_ALLOW_LOCKFILE_CHANGE: "1" };
const manifest = (version, kept = "1.0.0") =>
	`${JSON.stringify({ name: "web", version, dependencies: { "@pi/kept": kept, "left-pad": "1.0.0" } }, null, 2)}\n`;
const lock = (from, version) =>
	JSON.stringify({
		from,
		packages: {
			"apps/web": { version, dependencies: { "@pi/kept": "1.0.0", "left-pad": "1.0.0" } },
			"node_modules/left-pad": { version },
		},
	});

/** Creates an upstream repository holding packages/ext (or root when upstreamPath is "") and a fork copied from its first commit. */
async function setup(t, upstreamSection = "upstream", target = "extensions/ext", upstreamPath = "packages/ext") {
	const base = await mkdtemp(join(tmpdir(), "pi-extensions-upstream-"));
	t.after(() => rm(base, { recursive: true, force: true }));
	// `npm` on PATH is the stand-in, so no test reaches the registry and each can tell whether npm ran.
	await mkdir(join(base, "bin"));
	await writeFile(join(base, "bin/npm.mjs"), fakeNpm);
	await writeFile(join(base, "bin/npm"), `#!/bin/sh\nexec "${process.execPath}" "${join(base, "bin/npm.mjs")}" "$@"\n`, { mode: 0o755 });
	// The user's global config (hooks, signing) must not reach the throwaway repositories.
	const env = {
		...process.env,
		HOME: base,
		PATH: `${join(base, "bin")}${delimiter}${process.env.PATH}`,
		FAKE_NPM_CALLS: join(base, "npm-calls"),
		PI_ALLOW_LOCKFILE_CHANGE: "",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
		GIT_EDITOR: "true",
	};
	const repo = async (name) => {
		const dir = join(base, name);
		await mkdir(dir);
		const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
		git("init", "--quiet", "-b", "main");
		const commit = async (message, files, deletes = []) => {
			for (const [path, content] of Object.entries(files)) {
				await mkdir(dirname(join(dir, path)), { recursive: true });
				await writeFile(join(dir, path), content);
			}
			if (Object.keys(files).length > 0) git("add", "--", ...Object.keys(files));
			for (const path of deletes) git("rm", "--quiet", "--", path);
			git("commit", "--quiet", "-m", message);
			return git("rev-parse", "HEAD");
		};
		return { dir, git, commit, read: (path) => readFile(join(dir, path), "utf8") };
	};
	const upstream = await repo("upstream");
	const fork = await repo("fork");
	const prefix = upstreamPath ? `${upstreamPath}/` : "";
	const first = await upstream.commit("add ext", {
		[`${prefix}index.ts`]: "one\n",
		...(upstreamPath ? { "README.md": "readme\n" } : {}),
	});
	const sectionHeader = upstreamSection === "upstream" ? "[upstream]" : `[reference "${upstreamSection}"]`;
	const pathLine = upstreamPath ? `\tpath = ${upstreamPath}\n` : "";
	await fork.commit("import ext", {
		[`${target}/index.ts`]: "one\n",
		[`${target}/UPSTREAM`]: `${sectionHeader}\n\turl = ${upstream.dir}\n\tbranch = main\n${pathLine}\tcommit = ${first}\n`,
	});
	const runWith = (extra, ...args) => spawnSync(process.execPath, [script, ...args], { cwd: fork.dir, env: { ...env, ...extra }, encoding: "utf8" });
	const run = (...args) => runWith({}, ...args);
	const npmCalls = () => readFile(env.FAKE_NPM_CALLS, "utf8").catch(() => "");
	return { upstream, fork, first, run, runWith, npmCalls };
}

/**
 * Like `setup` for apps/web, which is an npm workspace of the fork here: the fork has a root lockfile and the real
 * lockfile check as its pre-commit hook, and upstream has released `upstreamManifest` with a changed index.ts.
 */
async function setupWorkspace(t, upstreamManifest = manifest("2.0.0")) {
	const repos = await setup(t, "upstream", "apps/web", "");
	const { upstream, fork, run } = repos;
	const base = await upstream.commit("add manifest", { "package.json": manifest("1.0.0") });
	await fork.commit("add workspace", {
		"package.json": '{"workspaces":["packages/*","apps/*"]}\n',
		"package-lock.json": lock("committed", "1.0.0"),
		"packages/kept/package.json": '{"name":"@pi/kept","version":"1.0.0"}\n',
		"extensions/.keep": "",
		"apps/web/package.json": manifest("1.0.0"),
		"apps/web/UPSTREAM": `[upstream]\n\turl = ${upstream.dir}\n\tbranch = main\n\tcommit = ${base}\n`,
	});
	await writeFile(join(fork.dir, ".git/hooks/pre-commit"), `#!/bin/sh\nexec "${process.execPath}" "${lockfileCheck}"\n`, { mode: 0o755 });
	const head = await upstream.commit("release", { "package.json": upstreamManifest, "index.ts": "two\n" });
	run("status");
	const imported = ["apps/web/UPSTREAM", "apps/web/index.ts", "apps/web/package.json"];
	return { ...repos, base, head, imported, staged: (...files) => files.map((file) => `M  ${file}`).join("\n") };
}

test("squashes upstream commits under path into one commit with range and summary", async (t) => {
	const { upstream, fork, first, run } = await setup(t);
	const c1 = await upstream.commit("change index", { "packages/ext/index.ts": "two\n" });
	const c2 = await upstream.commit("add helper", { "packages/ext/helper.ts": "help\n" });
	const head = await upstream.commit("change readme", { "README.md": "changed\n" });

	const status = run("status");
	assert.equal(status.status, 0, status.stderr);
	assert.match(status.stdout, new RegExp(`ext upstream: ${first.slice(0, 9)}\\.\\.${head.slice(0, 9)} in packages/ext`));
	assert.match(status.stdout, /change index/);
	assert.match(status.stdout, /add helper/);
	assert.doesNotMatch(status.stdout, /change readme/);

	const beforeCount = Number(fork.git("rev-list", "--count", "HEAD"));
	const imported = run("import", "ext");
	assert.equal(imported.status, 0, imported.stderr);
	assert.equal(Number(fork.git("rev-list", "--count", "HEAD")), beforeCount + 1);
	assert.equal(await fork.read("extensions/ext/index.ts"), "two\n");
	assert.equal(await fork.read("extensions/ext/helper.ts"), "help\n");
	assert.equal(fork.git("config", "-f", "extensions/ext/UPSTREAM", "upstream.commit"), head);
	assert.equal(fork.git("log", "-1", "--format=%s"), `chore(extensions): import ext upstream ${first.slice(0, 9)}..${head.slice(0, 9)}`);
	const body = fork.git("log", "-1", "--format=%b");
	assert.match(body, new RegExp(`- ${c2.slice(0, 7)} add helper`));
	assert.match(body, new RegExp(`- ${c1.slice(0, 7)} change index`));
	assert.doesNotMatch(body, /change readme/);
});

test("leaves out skipped commits and marks them in the squash commit body", async (t) => {
	const { upstream, fork, first, run } = await setup(t);
	const skipped = await upstream.commit("change index", { "packages/ext/index.ts": "two\n" });
	const kept = await upstream.commit("add extra", { "packages/ext/extra.ts": "extra\n" });
	run("status");

	const beforeCount = Number(fork.git("rev-list", "--count", "HEAD"));
	const imported = run("import", "ext", "--skip", skipped.slice(0, 9), "-m", "Skipped change index: it needs a decision.");
	assert.equal(imported.status, 0, imported.stderr);
	assert.equal(Number(fork.git("rev-list", "--count", "HEAD")), beforeCount + 1);
	assert.equal(await fork.read("extensions/ext/index.ts"), "one\n");
	assert.equal(await fork.read("extensions/ext/extra.ts"), "extra\n");
	assert.equal(fork.git("log", "-1", "--format=%s"), `chore(extensions): import ext upstream ${first.slice(0, 9)}..${kept.slice(0, 9)}`);
	const body = fork.git("log", "-1", "--format=%b");
	assert.match(body, /^Skipped change index: it needs a decision\./);
	assert.match(body, new RegExp(`- ${kept.slice(0, 7)} add extra`));
	assert.match(body, new RegExp(`- \\[skipped\\] ${skipped.slice(0, 7)} change index`));
});

test("stops on conflicts (UU and DU), follows renames, and squashes into one commit on record", async (t) => {
	const { upstream, fork, run } = await setup(t);
	const baseCommit = await upstream.commit("add more files", {
		"packages/ext/dropped.ts": "ci1\n",
		"packages/ext/old-name.ts": "line1\nline2\nline3\nline4\n",
	});
	await fork.commit("sync base", {
		"extensions/ext/old-name.ts": "line1\nline2\nline3\nfork-line4\n",
		"extensions/ext/index.ts": "fork\n",
		"extensions/ext/UPSTREAM": `[upstream]\n\turl = ${upstream.dir}\n\tbranch = main\n\tpath = packages/ext\n\tcommit = ${baseCommit}\n`,
	});
	const head = await upstream.commit(
		"upstream multi change",
		{
			"packages/ext/index.ts": "two\n",
			"packages/ext/dropped.ts": "ci2\n",
			"packages/ext/new-name.ts": "upstream-line1\nline2\nline3\nline4\n",
		},
		["packages/ext/old-name.ts"],
	);
	run("status");

	const beforeCount = Number(fork.git("rev-list", "--count", "HEAD"));
	const imported = run("import", "ext");
	assert.equal(imported.status, 1);
	assert.match(imported.stderr, /Conflict applying ext upstream/);
	// Rename merged fork edit automatically while conflicts wait for resolution.
	assert.equal(await fork.read("extensions/ext/new-name.ts"), "upstream-line1\nline2\nline3\nfork-line4\n");

	const early = run("record", "ext");
	assert.equal(early.status, 1);
	assert.match(early.stderr, /unresolved conflicts in index/);

	await writeFile(join(fork.dir, "extensions/ext/index.ts"), "fork two\n");
	fork.git("add", "extensions/ext/index.ts");
	fork.git("rm", "-f", "extensions/ext/dropped.ts");
	const recorded = run("record", "ext");
	assert.equal(recorded.status, 0, recorded.stderr);
	assert.equal(Number(fork.git("rev-list", "--count", "HEAD")), beforeCount + 1);
	assert.equal(fork.git("config", "-f", "extensions/ext/UPSTREAM", "upstream.commit"), head);
	assert.equal(await fork.read("extensions/ext/index.ts"), "fork two\n");
	assert.equal(fork.git("log", "-1", "--format=%s"), `chore(extensions): import ext upstream ${baseCommit.slice(0, 9)}..${head.slice(0, 9)}`);
	assert.equal(fork.git("status", "--porcelain"), "");
});

test("records again after a pre-commit hook rejected the squash commit", async (t) => {
	const { upstream, fork, first, run } = await setup(t);
	const head = await upstream.commit("change index", { "packages/ext/index.ts": "two\n" });
	run("status");
	const hook = join(fork.dir, ".git/hooks/pre-commit");
	await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

	assert.equal(run("import", "ext").status, 1);
	await rm(hook);
	const recorded = run("record", "ext");
	assert.equal(recorded.status, 0, recorded.stderr);
	assert.match(fork.git("show", "HEAD:extensions/ext/UPSTREAM"), new RegExp(`commit = ${head}`));
	assert.equal(await fork.read("extensions/ext/index.ts"), "two\n");
	assert.equal(fork.git("log", "-1", "--format=%s"), `chore(extensions): import ext upstream ${first.slice(0, 9)}..${head.slice(0, 9)}`);
	assert.equal(fork.git("status", "--porcelain"), "");
});

test("refuses to import when upstream rewrote the recorded commit away", async (t) => {
	const { upstream, run } = await setup(t);
	upstream.git("commit", "--quiet", "--amend", "-m", "rewritten add ext");

	const status = run("status");
	assert.equal(status.status, 0, status.stderr);
	assert.match(status.stdout, /ext upstream: rewritten/);
	const imported = run("import", "ext");
	assert.equal(imported.status, 1);
	assert.match(imported.stderr, /rewritten/);
});

test("records a reviewed reference commit without touching the extension", async (t) => {
	const { upstream, fork, run } = await setup(t, "other");
	const head = await upstream.commit("change index", { "packages/ext/index.ts": "two\n" });

	const status = run("status");
	assert.match(status.stdout, /ext reference other: .* in packages\/ext\n {2}\S+ change index/);
	assert.equal(run("import", "ext").status, 1);

	const recorded = run("record", "ext", "other", "-m", "No port candidate.");
	assert.equal(recorded.status, 0, recorded.stderr);
	assert.equal(fork.git("config", "-f", "extensions/ext/UPSTREAM", "reference.other.commit"), head);
	assert.equal(fork.git("log", "-1", "--format=%s%n%b"), `chore(extensions): review ext reference other ${head.slice(0, 9)}\nNo port candidate.`);
	assert.equal(await fork.read("extensions/ext/index.ts"), "one\n");
});

test("squashes root-level upstream commits into an app under apps/ named by its path", async (t) => {
	const { upstream, fork, first, run } = await setup(t, "upstream", "apps/web", "");
	await mkdir(join(fork.dir, "extensions"));
	await upstream.commit("change index", { "index.ts": "two\n" });
	const head = await upstream.commit("add page", { "page.ts": "page\n" });

	const status = run("status");
	assert.equal(status.status, 0, status.stderr);
	assert.match(status.stdout, new RegExp(`apps/web upstream: ${first.slice(0, 9)}\\.\\.${head.slice(0, 9)}`));

	const beforeCount = Number(fork.git("rev-list", "--count", "HEAD"));
	const imported = run("import", "apps/web");
	assert.equal(imported.status, 0, imported.stderr);
	assert.equal(Number(fork.git("rev-list", "--count", "HEAD")), beforeCount + 1);
	assert.equal(await fork.read("apps/web/index.ts"), "two\n");
	assert.equal(await fork.read("apps/web/page.ts"), "page\n");
	assert.equal(fork.git("config", "-f", "apps/web/UPSTREAM", "upstream.commit"), head);
	assert.equal(fork.git("log", "-1", "--format=%s"), `chore(web): import apps/web upstream ${first.slice(0, 9)}..${head.slice(0, 9)}`);
});

test("refuses import when unrelated changes are staged or target directory is dirty", async (t) => {
	const { upstream, fork, run } = await setup(t);
	await upstream.commit("change index", { "packages/ext/index.ts": "two\n" });
	run("status");

	await writeFile(join(fork.dir, "extensions/ext/index.ts"), "dirty\n");
	const dirtyImport = run("import", "ext");
	assert.equal(dirtyImport.status, 1);
	assert.match(dirtyImport.stderr, /has uncommitted changes/);
	fork.git("checkout", "--", "extensions/ext/index.ts");

	await writeFile(join(fork.dir, "other.txt"), "staged\n");
	fork.git("add", "other.txt");
	const stagedImport = run("import", "ext");
	assert.equal(stagedImport.status, 1);
	assert.match(stagedImport.stderr, /staged changes in index/);
});

test("drops excluded paths from both sides, so upstream changes to fork-deleted files neither conflict nor return", async (t) => {
	const { upstream, fork, run } = await setup(t);
	const withDemo = await upstream.commit("add demo", { "packages/ext/demo/a.ts": "a\n" });
	await fork.commit("delete demo", {
		"extensions/ext/UPSTREAM": `[upstream]\n\turl = ${upstream.dir}\n\tbranch = main\n\tpath = packages/ext\n\tcommit = ${withDemo}\n\texclude = demo\n\texclude = *.png\n`,
	});
	const demoOnly = await upstream.commit("change demo", {
		"packages/ext/demo/a.ts": "a2\n",
		"packages/ext/demo/b.ts": "b\n",
		"packages/ext/shot.png": "png\n",
	});
	const kept = await upstream.commit("change index and demo", {
		"packages/ext/index.ts": "two\n",
		"packages/ext/demo/a.ts": "a3\n",
		"packages/ext/assets/logo.png": "png\n",
	});

	const status = run("status");
	assert.equal(status.status, 0, status.stderr);
	assert.match(status.stdout, /change index and demo/);
	assert.doesNotMatch(status.stdout, /change demo\n/);
	assert.match(status.stdout, /review: git log -p \S+ -- packages\/ext ':\(exclude,glob\)packages\/ext\/demo'/);

	const imported = run("import", "ext");
	assert.equal(imported.status, 0, imported.stderr);
	assert.equal(await fork.read("extensions/ext/index.ts"), "two\n");
	// `*` stays within a directory: only the top-level image is excluded.
	assert.equal(
		fork.git("ls-files", "extensions/ext"),
		"extensions/ext/UPSTREAM\nextensions/ext/assets/logo.png\nextensions/ext/index.ts",
	);
	assert.equal(fork.git("config", "-f", "extensions/ext/UPSTREAM", "upstream.commit"), kept);
	const body = fork.git("log", "-1", "--format=%b");
	assert.match(body, new RegExp(`- ${kept.slice(0, 7)} change index and demo`));
	assert.doesNotMatch(body, new RegExp(demoOnly.slice(0, 7)));
	assert.equal(fork.git("status", "--porcelain"), "");
});

test("records an app whose new upstream commits touch only excluded paths without changing its files", async (t) => {
	const { upstream, fork, first, run } = await setup(t, "upstream", "apps/web", "");
	await mkdir(join(fork.dir, "extensions"));
	await fork.commit("exclude demo", {
		"apps/web/UPSTREAM": `[upstream]\n\turl = ${upstream.dir}\n\tbranch = main\n\tcommit = ${first}\n\texclude = demo\n`,
	});
	const head = await upstream.commit("add demo", { "demo/page.ts": "page\n" });
	run("status");

	const imported = run("import", "apps/web");
	assert.equal(imported.status, 0, imported.stderr);
	assert.equal(fork.git("ls-files", "apps/web"), "apps/web/UPSTREAM\napps/web/index.ts");
	assert.equal(fork.git("config", "-f", "apps/web/UPSTREAM", "upstream.commit"), head);
	assert.equal(fork.git("diff", "--name-only", "HEAD^", "HEAD"), "apps/web/UPSTREAM");
});

test("rejects an exclude with a ! exception", async (t) => {
	const { upstream, fork, first, run } = await setup(t);
	await fork.commit("bad exclude", {
		"extensions/ext/UPSTREAM": `[upstream]\n\turl = ${upstream.dir}\n\tbranch = main\n\tpath = packages/ext\n\tcommit = ${first}\n\texclude = !demo\n`,
	});
	const status = run("status");
	assert.equal(status.status, 1);
	assert.match(status.stderr, /exclude takes no ! exceptions/);
});

test("commits the refreshed root lockfile with an import that changes a workspace's package.json", async (t) => {
	const { fork, base, head, imported, runWith, npmCalls } = await setupWorkspace(t);

	const beforeCount = Number(fork.git("rev-list", "--count", "HEAD"));
	const result = runWith(allow, "import", "apps/web");
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Refreshed package-lock\.json for apps\/web\/package\.json/);
	// The hook ran on the commit and took the lockfile for the variable.
	assert.match(result.stderr, /PI_ALLOW_LOCKFILE_CHANGE is set, allowing commit/);
	assert.equal(Number(fork.git("rev-list", "--count", "HEAD")), beforeCount + 1);
	assert.equal(fork.git("log", "-1", "--format=%s"), `chore(web): import apps/web upstream ${base.slice(0, 9)}..${head.slice(0, 9)}`);
	assert.equal(fork.git("diff", "--name-only", "HEAD^", "HEAD"), [...imported, "package-lock.json"].join("\n"));
	assert.equal(await fork.read("apps/web/package.json"), manifest("2.0.0"));
	assert.equal(await fork.read("package-lock.json"), lock("committed", "2.0.0"));
	assert.equal(await npmCalls(), installed);
	assert.equal(fork.git("status", "--porcelain"), "");
});

test("calls no npm and takes no staged lockfile for an import that leaves a workspace's package.json as it is", async (t) => {
	const { fork, imported, run, runWith, npmCalls } = await setupWorkspace(t, manifest("1.0.0"));
	await fork.commit("fork change", { "apps/web/index.ts": "fork\n" });
	assert.equal(run("import", "apps/web").status, 1);
	await writeFile(join(fork.dir, "apps/web/index.ts"), "fork two\n");
	fork.git("add", "apps/web/index.ts");

	await writeFile(join(fork.dir, "package-lock.json"), lock("another session", "1.0.0"));
	fork.git("add", "package-lock.json");
	const refused = runWith(allow, "record", "apps/web");
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /staged changes outside apps\/web \(package-lock\.json\)/);
	fork.git("restore", "--staged", "--worktree", "--", "package-lock.json");

	const result = run("record", "apps/web");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(fork.git("diff", "--name-only", "HEAD^", "HEAD"), imported.slice(0, 2).join("\n"));
	assert.equal(await npmCalls(), "");
	assert.equal(fork.git("status", "--porcelain"), "");
});

test("calls no npm for an extension, which is no workspace, when its package.json changes", async (t) => {
	const { upstream, fork, run, npmCalls } = await setup(t);
	await fork.commit("add root", {
		"package.json": '{"workspaces":["packages/*","apps/*"]}\n',
		"package-lock.json": lock("committed", "1.0.0"),
	});
	await upstream.commit("add manifest", { "packages/ext/package.json": manifest("2.0.0") });
	run("status");

	const result = run("import", "ext");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(fork.git("diff", "--name-only", "HEAD^", "HEAD"), "extensions/ext/UPSTREAM\nextensions/ext/package.json");
	assert.equal(await npmCalls(), "");
	assert.equal(await fork.read("package-lock.json"), lock("committed", "1.0.0"));
});

test("keeps the import staged when the lockfile commit is not allowed, and record commits it once it is", async (t) => {
	const { fork, imported, staged, run, runWith, npmCalls } = await setupWorkspace(t);
	const refused = staged(...imported, "package-lock.json");

	const beforeCount = Number(fork.git("rev-list", "--count", "HEAD"));
	const result = run("import", "apps/web", "-m", "Why.");
	assert.equal(result.status, 1);
	assert.match(result.stderr, /run PI_ALLOW_LOCKFILE_CHANGE=1 node extensions\/upstream\.mjs record apps\/web with the same -m\./);
	// One message: the check's own text and a refused git commit do not show.
	assert.doesNotMatch(result.stderr, /git commit/);
	assert.equal(Number(fork.git("rev-list", "--count", "HEAD")), beforeCount);
	assert.equal(fork.git("status", "--porcelain"), refused);
	assert.equal(await fork.read("package-lock.json"), lock("committed", "2.0.0"));

	assert.equal(run("record", "apps/web", "-m", "Why.").status, 1);
	assert.equal(fork.git("status", "--porcelain"), refused);

	const recorded = runWith(allow, "record", "apps/web", "-m", "Why.");
	assert.equal(recorded.status, 0, recorded.stderr);
	assert.equal(Number(fork.git("rev-list", "--count", "HEAD")), beforeCount + 1);
	assert.equal(fork.git("diff", "--name-only", "HEAD^", "HEAD"), [...imported, "package-lock.json"].join("\n"));
	assert.match(fork.git("log", "-1", "--format=%b"), /^Why\.\n\n- \S+ release$/);
	assert.equal(fork.git("show", "HEAD:package-lock.json"), lock("committed", "2.0.0"));
	// Every run builds the lockfile again instead of trusting the staged one.
	assert.equal(await npmCalls(), installed.repeat(3));
	assert.equal(fork.git("status", "--porcelain"), "");
});

test("restores the lockfile when npm fails, and record refreshes it later", async (t) => {
	const { fork, imported, staged, run, runWith, npmCalls } = await setupWorkspace(t);

	const beforeCount = Number(fork.git("rev-list", "--count", "HEAD"));
	const failed = runWith({ ...allow, FAKE_NPM_FAILS: "1" }, "import", "apps/web");
	assert.equal(failed.status, 1);
	assert.match(failed.stderr, /npm error network request failed/);
	assert.match(failed.stderr, /then run node extensions\/upstream\.mjs record apps\/web\./);
	assert.equal(Number(fork.git("rev-list", "--count", "HEAD")), beforeCount);
	assert.equal(fork.git("status", "--porcelain"), staged(...imported));
	assert.equal(await fork.read("package-lock.json"), lock("committed", "1.0.0"));

	// A lockfile an earlier run staged comes back too.
	assert.equal(run("record", "apps/web").status, 1);
	assert.equal(runWith({ ...allow, FAKE_NPM_FAILS: "1" }, "record", "apps/web").status, 1);
	assert.equal(fork.git("status", "--porcelain"), staged(...imported, "package-lock.json"));
	assert.equal(await fork.read("package-lock.json"), lock("committed", "2.0.0"));

	const recorded = runWith(allow, "record", "apps/web");
	assert.equal(recorded.status, 0, recorded.stderr);
	assert.equal(Number(fork.git("rev-list", "--count", "HEAD")), beforeCount + 1);
	assert.equal(fork.git("diff", "--name-only", "HEAD^", "HEAD"), [...imported, "package-lock.json"].join("\n"));
	assert.equal(fork.git("show", "HEAD:package-lock.json"), lock("committed", "2.0.0"));
	assert.equal(await npmCalls(), installed.repeat(4));
	assert.equal(fork.git("status", "--porcelain"), "");
});

test("still refuses what the refresh did not make: staged files outside the app, another lockfile, unstaged manifests", async (t) => {
	const { fork, imported, staged, run, runWith, npmCalls } = await setupWorkspace(t);
	assert.equal(run("import", "apps/web").status, 1);
	assert.equal(await npmCalls(), installed);

	await writeFile(join(fork.dir, "package.json"), '{"workspaces":["packages/*","apps/*"],"version":"2"}\n');
	const unstaged = runWith(allow, "record", "apps/web");
	assert.equal(unstaged.status, 1);
	assert.match(unstaged.stderr, /unstaged changes:\n M package\.json\n/);
	fork.git("add", "package.json");
	const outside = runWith(allow, "record", "apps/web");
	assert.equal(outside.status, 1);
	assert.match(outside.stderr, /staged changes outside apps\/web \(package\.json\)/);
	fork.git("restore", "--staged", "--worktree", "--", "package.json");
	// Neither run reached npm.
	assert.equal(await npmCalls(), installed);
	assert.equal(fork.git("status", "--porcelain"), staged(...imported, "package-lock.json"));

	// A staged lockfile that is not the one npm builds from the committed lockfile is somebody else's.
	await writeFile(join(fork.dir, "package-lock.json"), lock("another session", "2.0.0"));
	fork.git("add", "package-lock.json");
	const foreign = runWith(allow, "record", "apps/web");
	assert.equal(foreign.status, 1);
	assert.match(foreign.stderr, /the staged package-lock\.json is not what npm install builds/);
	assert.equal(await fork.read("package-lock.json"), lock("another session", "2.0.0"));
	assert.equal(fork.git("status", "--porcelain"), staged(...imported, "package-lock.json"));
	assert.equal(fork.git("log", "-1", "--format=%s"), "add workspace");
});

test("refreshes the lockfile when record finishes an import whose conflicts were resolved by hand", async (t) => {
	const { fork, imported, runWith, npmCalls } = await setupWorkspace(t);
	await fork.commit("fork change", { "apps/web/index.ts": "fork\n" });

	const beforeCount = Number(fork.git("rev-list", "--count", "HEAD"));
	const conflicted = runWith(allow, "import", "apps/web");
	assert.equal(conflicted.status, 1);
	assert.match(conflicted.stderr, /Conflict applying apps\/web upstream/);
	assert.equal(await npmCalls(), "");

	await writeFile(join(fork.dir, "apps/web/index.ts"), "fork two\n");
	fork.git("add", "apps/web/index.ts");
	const recorded = runWith(allow, "record", "apps/web");
	assert.equal(recorded.status, 0, recorded.stderr);
	assert.equal(Number(fork.git("rev-list", "--count", "HEAD")), beforeCount + 1);
	assert.equal(fork.git("diff", "--name-only", "HEAD^", "HEAD"), [...imported, "package-lock.json"].join("\n"));
	assert.equal(fork.git("show", "HEAD:package-lock.json"), lock("committed", "2.0.0"));
	assert.equal(await npmCalls(), installed);
	assert.equal(fork.git("status", "--porcelain"), "");
});

test("pins the imported package.json to the fork's workspace versions before it refreshes the lockfile", async (t) => {
	// Upstream moved to a release of @pi/kept that the fork's packages/kept does not have.
	const { fork, imported, runWith } = await setupWorkspace(t, manifest("2.0.0", "2.0.0"));

	const result = runWith(allow, "import", "apps/web");
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /\n {2}apps\/web\/package\.json: @pi\/kept 2\.0\.0 -> 1\.0\.0\n/);
	assert.equal(fork.git("show", "HEAD:apps/web/package.json"), manifest("2.0.0").trimEnd());
	assert.equal(fork.git("show", "HEAD:package-lock.json"), lock("committed", "2.0.0"));
	assert.equal(fork.git("diff", "--name-only", "HEAD^", "HEAD"), [...imported, "package-lock.json"].join("\n"));
	assert.equal(fork.git("status", "--porcelain"), "");
});

test("preserves [skipped] markers when record finishes an import stopped by the lockfile gate", async (t) => {
	const { upstream, fork, run, runWith } = await setupWorkspace(t);
	const skipped = await upstream.commit("skip this", { "skip.ts": "skip\n" });
	run("status");
	const stateFile = join(fork.dir, ".git", "pi-upstream-skip-apps_web");

	const stopped = run("import", "apps/web", "--skip", skipped.slice(0, 9), "-m", "Skipped skip.ts.");
	assert.equal(stopped.status, 1);
	assert.match(stopped.stderr, /PI_ALLOW_LOCKFILE_CHANGE=1/);
	assert.equal(existsSync(stateFile), true);

	const recorded = runWith(allow, "record", "apps/web", "-m", "Skipped skip.ts.");
	assert.equal(recorded.status, 0, recorded.stderr);
	assert.equal(existsSync(stateFile), false);
	assert.equal(existsSync(join(fork.dir, "apps/web/skip.ts")), false);
	const body = fork.git("log", "-1", "--format=%b");
	assert.match(body, /^Skipped skip\.ts\./);
	assert.match(body, new RegExp(`- \\[skipped\\] ${skipped.slice(0, 7)} skip this`));
	assert.match(body, /- \S+ release/);
});

test("preserves [skipped] markers when record finishes an import stopped by conflicts", async (t) => {
	const { upstream, fork, run } = await setup(t);
	await fork.commit("fork change", { "extensions/ext/index.ts": "fork\n" });
	const skipped = await upstream.commit("skip helper", { "packages/ext/skip.ts": "skip\n" });
	const conflicting = await upstream.commit("conflict index", { "packages/ext/index.ts": "two\n" });
	run("status");
	const stateFile = join(fork.dir, ".git", "pi-upstream-skip-ext");

	const conflicted = run("import", "ext", "--skip", skipped.slice(0, 9));
	assert.equal(conflicted.status, 1);
	assert.match(conflicted.stderr, /Conflict applying ext upstream/);
	assert.equal(existsSync(stateFile), true);

	await writeFile(join(fork.dir, "extensions/ext/index.ts"), "fork two\n");
	fork.git("add", "extensions/ext/index.ts");
	const recorded = run("record", "ext");
	assert.equal(recorded.status, 0, recorded.stderr);
	assert.equal(existsSync(stateFile), false);
	assert.equal(existsSync(join(fork.dir, "extensions/ext/skip.ts")), false);
	const body = fork.git("log", "-1", "--format=%b");
	assert.match(body, new RegExp(`- ${conflicting.slice(0, 7)} conflict index`));
	assert.match(body, new RegExp(`- \\[skipped\\] ${skipped.slice(0, 7)} skip helper`));
});

test("does not inherit stale [skipped] markers on a fresh import without --skip", async (t) => {
	const { upstream, fork, run } = await setup(t);
	await fork.commit("fork change", { "extensions/ext/index.ts": "fork\n" });
	const skipped = await upstream.commit("skip helper", { "packages/ext/skip.ts": "skip\n" });
	const kept = await upstream.commit("conflict index", { "packages/ext/index.ts": "two\n" });
	run("status");
	const stateFile = join(fork.dir, ".git", "pi-upstream-skip-ext");

	const conflicted = run("import", "ext", "--skip", skipped.slice(0, 9));
	assert.equal(conflicted.status, 1);
	assert.equal(existsSync(stateFile), true);

	// Abort the conflicted import and reset fork change so a fresh import without --skip applies cleanly.
	fork.git("restore", "--staged", "--worktree", "--", "extensions/ext");
	await fork.commit("restore upstream index", { "extensions/ext/index.ts": "one\n" });

	const fresh = run("import", "ext");
	assert.equal(fresh.status, 0, fresh.stderr);
	assert.equal(existsSync(stateFile), false);
	assert.equal(await fork.read("extensions/ext/skip.ts"), "skip\n");
	const body = fork.git("log", "-1", "--format=%b");
	assert.doesNotMatch(body, /\[skipped\]/);
	assert.match(body, new RegExp(`- ${kept.slice(0, 7)} conflict index`));
	assert.match(body, new RegExp(`- ${skipped.slice(0, 7)} skip helper`));
});
