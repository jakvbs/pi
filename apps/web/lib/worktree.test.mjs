import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./worktree.ts");
}

async function git(cwd, args) {
  await execFileAsync("git", ["-C", cwd, ...args]);
}

test("main and linked worktrees share one canonical project root", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const linked = path.join(tempRoot, "linked");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "feature/test", linked]);

  const { findCurrentWorktreePath, listWorktrees, resolveProject } = await loadSubject();
  const mainProject = await resolveProject(`${repo}${path.sep}`);
  const linkedProject = await resolveProject(linked);

  assert.equal(mainProject.isTopLevel, true);
  assert.equal(mainProject.isWorktree, false);
  assert.equal(linkedProject.isTopLevel, true);
  assert.equal(linkedProject.isWorktree, true);
  assert.equal(linkedProject.branch, "feature/test");
  assert.equal(mainProject.projectRoot, linkedProject.projectRoot);

  const worktrees = await listWorktrees(linked);
  const listedLinked = worktrees.find((worktree) => worktree.branch === "feature/test");
  assert.ok(listedLinked);
  assert.equal(findCurrentWorktreePath(worktrees, `${linked}${path.sep}`), listedLinked.path);
});

test("a removed worktree resolves back to the repo it branched from", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-removed-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  await execFileAsync("git", ["init", repo]);

  const { inferRemovedWorktree, resolveProject } = await loadSubject();

  // Both project resolution paths agree on the repo and the display branch.
  const removed = path.join(`${repo}-worktrees`, "pi-web-agent-abc");
  assert.equal(inferRemovedWorktree(removed)?.projectRoot, realpathSync(repo));
  assert.deepEqual(await resolveProject(removed), inferRemovedWorktree(removed));

  // A cwd that is gone for any other reason has no repo to fall back to.
  assert.equal(inferRemovedWorktree(path.join(tempRoot, "not-a-worktree-dir")), null);
  assert.equal(inferRemovedWorktree(path.join(`${tempRoot}-worktrees`, "orphan")), null);
});

test("a worktree folder left without its .git pointer resolves back to its repo", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-unlinked-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  // An interrupted `git worktree remove`: git deletes the checkout's `.git`
  // pointer first, so what is left is a plain folder holding a worktree.
  const stranded = path.join(`${repo}-worktrees`, "pi-web-agent-abc");
  await git(repo, ["worktree", "add", "-b", "pi-web-agent-abc", stranded]);
  await rm(path.join(stranded, ".git"), { force: true });
  await assert.rejects(execFileAsync("git", ["-C", stranded, "rev-parse", "--git-common-dir"]));

  const { inferRemovedWorktree, resolveProject } = await loadSubject();
  assert.deepEqual(await resolveProject(stranded), {
    projectRoot: realpathSync(repo),
    branch: "pi-web-agent-abc",
    isWorktree: true,
    isTopLevel: true,
  });
  assert.deepEqual(await resolveProject(stranded), inferRemovedWorktree(stranded));

  // The remove that failed after deleting the admin dir leaves the `.git`
  // file pointing at nothing; git refuses that folder the same way.
  const dangling = path.join(`${repo}-worktrees`, "pi-web-agent-def");
  await git(repo, ["worktree", "add", "-b", "pi-web-agent-def", dangling]);
  await rm(path.join(repo, ".git", "worktrees", "pi-web-agent-def"), { recursive: true, force: true });
  await assert.rejects(execFileAsync("git", ["-C", dangling, "rev-parse", "--git-common-dir"]));
  assert.equal((await resolveProject(dangling)).projectRoot, realpathSync(repo));

  // A folder outside the convention keeps its own identity: git fails for it
  // too, and nothing groups it into a neighbouring repository.
  const plain = path.join(tempRoot, "plain");
  await mkdir(plain);
  assert.equal((await resolveProject(plain)).projectRoot, plain);

  // A repository of its own (a `.git` directory) that git refuses stays apart
  // even under the convention: it never was a linked worktree.
  const ownRepo = path.join(`${repo}-worktrees`, "clone");
  await mkdir(path.join(ownRepo, ".git"), { recursive: true });
  await assert.rejects(execFileAsync("git", ["-C", ownRepo, "rev-parse", "--git-common-dir"]));
  assert.equal((await resolveProject(ownRepo)).projectRoot, ownRepo);
});

test("recognizes submodule and dirty-worktree removal errors as forceable", async () => {
  const { worktreeRemovalRequiresForce } = await loadSubject();

  assert.equal(worktreeRemovalRequiresForce("fatal: working trees containing submodules cannot be moved or removed"), true);
  assert.equal(worktreeRemovalRequiresForce("fatal: '/tmp/linked' contains modified or untracked files, use --force to delete it"), true);
  assert.equal(worktreeRemovalRequiresForce("fatal: worktree is dirty"), true);
  // A locked worktree needs `remove -f -f`; a single force would still fail.
  assert.equal(worktreeRemovalRequiresForce("fatal: cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"), false);
  assert.equal(worktreeRemovalRequiresForce("fatal: unrelated git failure"), false);
});

test("tells files a worktree still holds from submodules it contains", async () => {
  const { worktreeHasUncommittedFiles } = await loadSubject();

  assert.equal(worktreeHasUncommittedFiles("fatal: '/tmp/linked' contains modified or untracked files, use --force to delete it"), true);
  assert.equal(worktreeHasUncommittedFiles("fatal: worktree is dirty"), true);
  assert.equal(worktreeHasUncommittedFiles("fatal: working trees containing submodules cannot be moved or removed"), false);
  assert.equal(worktreeHasUncommittedFiles("fatal: unrelated git failure"), false);
});

test("forced worktree removal passes Git's force flag", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-force-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const linked = path.join(tempRoot, "linked");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "feature/force", linked]);
  await writeFile(path.join(linked, "untracked.txt"), "discard me\n");

  const { removeWorktree } = await loadSubject();
  await removeWorktree(repo, linked, true);
  assert.equal(existsSync(linked), false);
});

test("worktree removal accepts a path that runs through a link", async (t) => {
  // Git lists worktrees by their real path; macOS's tmpdir is a link to /private/var.
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-link-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const alias = path.join(tempRoot, "alias");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "feature/link", path.join(tempRoot, "linked")]);
  await symlink(tempRoot, alias, "dir");

  const { removeWorktree } = await loadSubject();
  await removeWorktree(repo, path.join(alias, "linked"));
  assert.equal(existsSync(path.join(tempRoot, "linked")), false);
});

test("worktrees of bare clones group under their clone, not the folder holding them (#1049)", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-bare-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const source = path.join(tempRoot, "source");
  await execFileAsync("git", ["init", source]);
  await git(source, ["config", "user.name", "Pi Web Test"]);
  await git(source, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(source, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(source, "README.md"), "# test\n");
  await git(source, ["add", "README.md"]);
  await git(source, ["commit", "-m", "initial"]);

  // parent/repo1.git/worktree1 and parent/repo2.git/worktree1
  const parent = path.join(tempRoot, "parent");
  for (const name of ["repo1.git", "repo2.git"]) {
    await git(tempRoot, ["clone", "--bare", source, path.join(parent, name)]);
    await git(path.join(parent, name), ["worktree", "add", "-b", "worktree1", path.join(parent, name, "worktree1")]);
  }
  // The `.bare` layout: project/.git is a file pointing at project/.bare.
  const project = path.join(tempRoot, "project");
  await git(tempRoot, ["clone", "--bare", source, path.join(project, ".bare")]);
  await writeFile(path.join(project, ".git"), "gitdir: ./.bare\n");
  await git(project, ["worktree", "add", "-b", "feature", path.join(project, "feature")]);

  const { addWorktree, invalidateProjectCache, resolveProject } = await loadSubject();
  for (const name of ["repo1.git", "repo2.git"]) {
    const clone = path.join(parent, name);
    const linked = await resolveProject(path.join(clone, "worktree1"));
    assert.equal(linked.isWorktree, true);
    assert.equal(linked.projectRoot, clone);
    assert.equal((await resolveProject(clone)).projectRoot, clone);
  }
  assert.equal((await resolveProject(path.join(project, "feature"))).projectRoot, project);

  // A new worktree goes to that clone, beside it.
  const created = await addWorktree(path.join(parent, "repo1.git"), "created");
  assert.equal(created.path, path.join(parent, "repo1.git-worktrees", "created"));
  assert.equal((await resolveProject(created.path)).projectRoot, path.join(parent, "repo1.git"));

  // Its sessions stay in that project once the folder is gone.
  await rm(created.path, { recursive: true, force: true });
  invalidateProjectCache();
  assert.equal((await resolveProject(created.path)).projectRoot, path.join(parent, "repo1.git"));
});

async function linkedWorktree(t, prefix) {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const repo = path.join(tempRoot, "repo");
  const linked = path.join(tempRoot, "linked");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "feature/phantom", linked]);
  return { tempRoot, repo, linked };
}

/** Runs `fn` with a `git` on PATH that is killed before it answers. */
async function withKilledGit(t, tempRoot, fn) {
  const bin = path.join(tempRoot, "killed-bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), "#!/bin/sh\nkill -9 $$\n");
  await chmod(path.join(bin, "git"), 0o755);
  t.mock.method(console, "error", () => {});
  const savedPath = process.env.PATH;
  process.env.PATH = bin;
  try {
    return await fn();
  } finally {
    process.env.PATH = savedPath;
  }
}

test("a killed git is not cached as the worktree's project (phantom project)", { skip: process.platform === "win32" }, async (t) => {
  const { tempRoot, repo, linked } = await linkedWorktree(t, "pi-web-worktree-killed-");
  const { resolveProject } = await loadSubject();

  const degraded = await withKilledGit(t, tempRoot, () => resolveProject(linked));
  assert.equal(degraded.projectRoot, linked);
  assert.equal(degraded.isWorktree, false);

  // The failed run never entered the cache: the next request resolves again.
  const healed = await resolveProject(linked);
  assert.equal(healed.projectRoot, repo);
  assert.equal(healed.isWorktree, true);
  assert.equal(healed.branch, "feature/phantom");
});

test("a killed git during a background refresh keeps the stale project", { skip: process.platform === "win32" }, async (t) => {
  const { tempRoot, repo, linked } = await linkedWorktree(t, "pi-web-worktree-refresh-");
  const { resolveProject } = await loadSubject();
  assert.equal((await resolveProject(linked)).projectRoot, repo);
  globalThis.__piProjectCache.get(linked).expiresAt = 0;

  await withKilledGit(t, tempRoot, async () => {
    assert.equal((await resolveProject(linked)).projectRoot, repo);
    await Promise.allSettled(globalThis.__piProjectRefresh.values());
  });

  const kept = globalThis.__piProjectCache.get(linked).info;
  assert.equal(kept.projectRoot, repo);
  assert.equal(kept.isWorktree, true);
});

test("a removed worktree typed in another letter case resolves alike on both paths", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-case-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const repo = path.join(tempRoot, "MyRepo");
  await execFileAsync("git", ["init", repo]);
  // Only a case-insensitive filesystem (macOS, Windows) finds `myrepo`.
  if (!existsSync(path.join(tempRoot, "myrepo"))) return t.skip("case-sensitive filesystem");

  const { inferRemovedWorktree, resolveProject } = await loadSubject();
  // The OS realpath would rewrite `myrepo` to `MyRepo`; Node's JS one, as realpathSync, does not.
  const removed = path.join(tempRoot, "myrepo-worktrees", "feat");
  assert.deepEqual(await resolveProject(removed), inferRemovedWorktree(removed));
});

test("simultaneous cold resolutions share one Git process per cwd", { skip: process.platform === "win32" }, async (t) => {
  const { tempRoot, repo, linked } = await linkedWorktree(t, "pi-web-worktree-shared-");
  const { resolveProject } = await loadSubject();
  const bin = path.join(tempRoot, "counting-bin");
  const calls = path.join(tempRoot, "calls");
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), '#!/bin/sh\nprintf "call\\n" >> "$PI_TEST_GIT_CALLS"\nPATH="$PI_TEST_GIT_PATH" exec git "$@"\n', { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PI_TEST_GIT_PATH = savedPath ?? "";
  process.env.PI_TEST_GIT_CALLS = calls;
  process.env.PATH = bin;
  try {
    const results = await Promise.all(Array.from({ length: 8 }, () => resolveProject(linked)));
    assert.ok(results.every((project) => project.projectRoot === repo));
    assert.equal(await readFile(calls, "utf8"), "call\n");
  } finally {
    process.env.PATH = savedPath;
    delete process.env.PI_TEST_GIT_PATH;
    delete process.env.PI_TEST_GIT_CALLS;
  }
});

test("git's own answers are cached, outside a repository or not", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-plain-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const { resolveProject } = await loadSubject();
  const errors = t.mock.method(console, "error", () => {});

  const plain = path.join(tempRoot, "plain");
  await mkdir(plain);
  assert.equal((await resolveProject(plain)).projectRoot, plain);
  assert.ok(globalThis.__piProjectCache.has(plain));

  // A permanent failure (here safe.directory refusing the repo) is cached too,
  // so a broken cwd does not spawn git and log on every session list.
  const { repo } = await linkedWorktree(t, "pi-web-worktree-dubious-");
  // Ignore the machine's git config: GitHub's runners vouch for every path
  // with `safe.directory = *`, which would defeat the ownership refusal.
  const saved = {
    GIT_TEST_ASSUME_DIFFERENT_OWNER: process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  };
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  process.env.GIT_CONFIG_GLOBAL = os.devNull;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  try {
    assert.equal((await resolveProject(repo)).isTopLevel, false);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.ok(globalThis.__piProjectCache.has(repo));
  assert.equal(errors.mock.callCount(), 0);
});

async function gitOut(cwd, args) {
  return (await execFileAsync("git", ["-C", cwd, ...args])).stdout.trim();
}

test("New worktree checks out an existing branch, and names the checkout that already has it (#1431)", async (t) => {
  const { tempRoot, repo, linked } = await linkedWorktree(t, "pi-web-worktree-existing-");
  const origin = path.join(tempRoot, "origin");
  const clone = path.join(tempRoot, "clone");
  await git(tempRoot, ["clone", "--bare", repo, origin]);
  await git(origin, ["branch", "remote-only"]);
  await git(tempRoot, ["clone", origin, clone]);
  await git(clone, ["branch", "free"]);
  const { addWorktree, WorktreeBranchInUseError } = await loadSubject();

  // A local branch nobody has checked out: into the new worktree, not recreated.
  const free = await addWorktree(clone, "free");
  assert.equal(free.path, path.join(`${clone}-worktrees`, "free"));
  assert.equal(await gitOut(free.path, ["symbolic-ref", "HEAD"]), "refs/heads/free");
  // A branch only the remote has: a local one tracking it.
  const remote = await addWorktree(clone, "remote-only");
  assert.equal(await gitOut(remote.path, ["rev-parse", "--abbrev-ref", "@{upstream}"]), "origin/remote-only");

  const refusal = async (cwd, branch, worktreePath, missing = false) => {
    await assert.rejects(addWorktree(cwd, branch), (error) => {
      assert.ok(error instanceof WorktreeBranchInUseError, String(error));
      assert.equal(error.branch, branch);
      assert.equal(error.worktreePath, worktreePath);
      assert.equal(error.missing, missing);
      return true;
    });
  };
  // Checked out elsewhere: the main checkout, a worktree made by hand, one
  // made here (its folder is the new one's, so that is not what is reported).
  await refusal(repo, "feature/phantom", linked);
  await refusal(clone, await gitOut(clone, ["symbolic-ref", "--short", "HEAD"]), clone);
  await refusal(clone, "free", free.path);
  // A worktree whose folder is gone is not listed, and still holds its branch.
  await rm(linked, { recursive: true, force: true });
  await refusal(repo, "feature/phantom", linked, true);
});

test("New worktree again after its folder was deleted says so, not git's missing-worktree refusal (#1431)", async (t) => {
  const { repo } = await linkedWorktree(t, "pi-web-worktree-deleted-");
  const { addWorktree, listWorktrees, WorktreeBranchInUseError } = await loadSubject();
  const created = await addWorktree(repo, "foo");
  await rm(created.path, { recursive: true, force: true });
  assert.equal((await listWorktrees(repo)).some((worktree) => worktree.branch === "foo"), false);

  await assert.rejects(addWorktree(repo, "foo"), (error) => {
    assert.ok(error instanceof WorktreeBranchInUseError, String(error));
    assert.equal(error.worktreePath, created.path);
    assert.equal(error.missing, true);
    assert.match(error.message, /git worktree prune/);
    return true;
  });
  // Nothing was pruned: the entry is the user's to clear.
  assert.match(await gitOut(repo, ["worktree", "list", "--porcelain"]), /prunable/);
  await git(repo, ["worktree", "prune"]);
  assert.equal((await addWorktree(repo, "foo")).path, created.path);
});


// F107: removing a worktree never leaves part of it at its path. A checkout with ignored
// node_modules, its files listed so a test can tell whole from half-deleted.
async function checkoutWithNodeModules(t, prefix, { packages = 4, filesPerPackage = 3 } = {}) {
  const { repo } = await linkedWorktree(t, prefix);
  await writeFile(path.join(repo, ".gitignore"), "node_modules/\n");
  for (let i = 0; i < 20; i += 1) await writeFile(path.join(repo, `tracked-${i}.txt`), `${i}\n`);
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "tracked files"]);
  const worktree = path.join(`${repo}-worktrees`, "agent");
  await git(repo, ["worktree", "add", "-b", "agent", worktree]);
  const files = Array.from({ length: 20 }, (_, i) => `tracked-${i}.txt`);
  for (let p = 0; p < packages; p += 1) {
    await mkdir(path.join(worktree, "node_modules", `pkg-${p}`), { recursive: true });
    for (let f = 0; f < filesPerPackage; f += 1) {
      const file = path.join("node_modules", `pkg-${p}`, `${f}.js`);
      await writeFile(path.join(worktree, file), "export {};\n");
      files.push(file);
    }
  }
  return { repo, worktree, files };
}

/** The checkout at `worktree` is entirely there, or not there at all; never part of it. */
function assertWholeOrGone(worktree, files) {
  if (!existsSync(worktree)) return "gone";
  const missing = files.filter((file) => !existsSync(path.join(worktree, file)));
  assert.deepEqual(missing.slice(0, 5), [], `${missing.length} of ${files.length} files missing at the kept path`);
  return "whole";
}

async function trashBeside(worktree) {
  return (await readdir(path.dirname(worktree))).filter((name) => name.startsWith(`.${path.basename(worktree)}.removing-`));
}

test("a removal killed mid-delete leaves the worktree's path whole or gone, and its branch (F107)", { skip: process.platform === "win32", timeout: 60_000 }, async (t) => {
  const { repo, worktree, files } = await checkoutWithNodeModules(t, "pi-web-worktree-kill-", { packages: 40, filesPerPackage: 100 });
  const jiti = import.meta.resolve("jiti");
  const subject = new URL("./worktree.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", [
    `const { createJiti } = await import(${JSON.stringify(jiti)});`,
    `const { removeWorktree } = await createJiti(${JSON.stringify(subject)}).import(${JSON.stringify(subject)});`,
    `await removeWorktree(${JSON.stringify(repo)}, ${JSON.stringify(worktree)});`,
  ].join("\n")], { stdio: "inherit" });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  // Kill the moment anything under the path is gone: the removal is then deleting.
  const sentinels = [...files.filter((file) => file.endsWith("/0.js")), ...files.filter((file) => file.startsWith("tracked-"))];
  let finished = false;
  void exited.then(() => { finished = true; });
  while (!finished && existsSync(worktree) && sentinels.every((file) => existsSync(path.join(worktree, file)))) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  child.kill("SIGKILL");
  const { signal } = await exited;
  assert.equal(signal, "SIGKILL", "the removal finished before it could be killed; the test proves nothing");

  assert.equal(assertWholeOrGone(worktree, files), "gone");
  assert.equal(await gitOut(repo, ["rev-parse", "--verify", "--quiet", "refs/heads/agent"]), await gitOut(repo, ["rev-parse", "HEAD"]));
});

test("a read-only folder in ignored node_modules leaves the worktree's path gone, not half-deleted (F107)", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const { repo, worktree, files } = await checkoutWithNodeModules(t, "pi-web-worktree-readonly-");
  await chmod(path.join(worktree, "node_modules", "pkg-1"), 0o555);
  // After hooks run in order, so this one would come after the temp folder's removal.
  const restore = () => execFileAsync("chmod", ["-R", "u+w", path.dirname(worktree)]);
  const { addWorktree, removeWorktree } = await loadSubject();

  let removal;
  try {
    removal = await removeWorktree(repo, worktree);
  } finally {
    await restore();
  }
  assert.equal(assertWholeOrGone(worktree, files), "gone");
  // The undeletable copy stays beside it, still listed by git, and is reported; the branch is untouched.
  const trash = await trashBeside(worktree);
  assert.equal(trash.length, 1);
  const moved = path.join(path.dirname(worktree), trash[0]);
  assert.equal(removal.leftover?.path, moved);
  assert.match(removal.leftover?.reason ?? "", /EACCES|permission denied/i);
  assert.ok((await gitOut(repo, ["worktree", "list", "--porcelain"])).includes(`worktree ${moved}\n`));
  assert.equal(await gitOut(repo, ["rev-parse", "--verify", "--quiet", "refs/heads/agent"]), await gitOut(repo, ["rev-parse", "HEAD"]));

  // The next removal in the repository removes it through git; a folder git does not list is not its to touch.
  const user = path.join(path.dirname(worktree), ".notes.removing-11111111-2222-3333-4444-555555555555");
  await mkdir(user);
  const next = await addWorktree(repo, "next");
  assert.deepEqual(await removeWorktree(repo, next.path), {});
  assert.deepEqual(await trashBeside(worktree), []);
  assert.doesNotMatch(await gitOut(repo, ["worktree", "list", "--porcelain"]), /removing-/);
  assert.equal(existsSync(user), true);
});

test("a large checkout is removed when clean and refused as dirty with many untracked files (F107)", { timeout: 120_000 }, async (t) => {
  // git() buffers 1 MiB of output; the status of 15k untracked files is larger.
  const { repo } = await linkedWorktree(t, "pi-web-worktree-large-");
  const name = (prefix, i) => `${prefix}-${String(i).padStart(6, "0")}-${"x".repeat(60)}.txt`;
  await Promise.all(Array.from({ length: 12_000 }, (_, i) => writeFile(path.join(repo, name("tracked", i)), "")));
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-qm", "many files"]);
  assert.ok((await execFileAsync("git", ["-C", repo, "ls-files", "--stage", "-z"], { maxBuffer: 64 * 1024 * 1024 })).stdout.length > 1024 * 1024);
  const { addWorktree, removeWorktree, worktreeRemovalRequiresForce } = await loadSubject();

  const clean = await addWorktree(repo, "clean");
  await removeWorktree(repo, clean.path);
  assert.equal(existsSync(clean.path), false);

  const dirty = await addWorktree(repo, "dirty");
  await Promise.all(Array.from({ length: 15_000 }, (_, i) => writeFile(path.join(dirty.path, name("untracked", i)), "")));
  // The route answers 409 dirty, so the UI offers force.
  await assert.rejects(removeWorktree(repo, dirty.path), (error) => worktreeRemovalRequiresForce(error.message));
  assert.equal(existsSync(path.join(dirty.path, name("tracked", 0))), true);
  await removeWorktree(repo, dirty.path, true);
  assert.equal(existsSync(dirty.path), false);
});

test("removing a worktree leaves the entries of siblings whose folders are away for now (F107)", async (t) => {
  const { tempRoot, repo } = await linkedWorktree(t, "pi-web-worktree-siblings-");
  const { addWorktree, removeWorktree } = await loadSubject();
  const [doomed, staged, detached] = [await addWorktree(repo, "doomed"), await addWorktree(repo, "staged"), await addWorktree(repo, "detached")];
  await writeFile(path.join(staged.path, "new.txt"), "staged\n");
  await git(staged.path, ["add", "new.txt"]);
  await git(detached.path, ["checkout", "-q", "--detach"]);
  await writeFile(path.join(detached.path, "work.txt"), "work\n");
  await git(detached.path, ["add", "work.txt"]);
  await git(detached.path, ["commit", "-qm", "detached work"]);
  const detachedHead = await gitOut(detached.path, ["rev-parse", "HEAD"]);
  // An unmounted drive, or a folder moved for a while.
  const away = path.join(tempRoot, "away");
  await mkdir(away);
  for (const worktree of [staged, detached]) await rename(worktree.path, path.join(away, path.basename(worktree.path)));

  await removeWorktree(repo, doomed.path);
  for (const worktree of [staged, detached]) await rename(path.join(away, path.basename(worktree.path)), worktree.path);

  assert.equal(existsSync(doomed.path), false);
  assert.equal(await gitOut(staged.path, ["diff", "--cached", "--name-only"]), "new.txt");
  assert.equal(await gitOut(detached.path, ["rev-parse", "HEAD"]), detachedHead);
  assert.match(await gitOut(detached.path, ["reflog", "-1", "--format=%gs"]), /detached work/);
  assert.equal((await gitOut(repo, ["worktree", "list"])).split("\n").length, 4);
});

test("a moved checkout whose git entry cannot be dropped is still deleted, and reported (F107)", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const { repo, worktree } = await checkoutWithNodeModules(t, "pi-web-worktree-admin-");
  const admin = path.join(repo, ".git", "worktrees");
  const { addWorktree, removeWorktree } = await loadSubject();
  const next = await addWorktree(repo, "next");
  await chmod(admin, 0o555);
  let removal;
  try {
    removal = await removeWorktree(repo, worktree);
  } finally {
    await chmod(admin, 0o755);
  }
  assert.equal(existsSync(worktree), false);
  assert.deepEqual(await trashBeside(worktree), []);
  assert.match(removal.leftover?.path ?? "", /\.agent\.removing-/);
  assert.match(removal.leftover?.reason ?? "", /Permission denied|EACCES/i);

  // git emptied the entry before it failed: it lists nothing, and the branch can be checked out again.
  assert.deepEqual(await removeWorktree(repo, next.path), {});
  assert.doesNotMatch(await gitOut(repo, ["worktree", "list", "--porcelain"]), /removing-|agent/);
  assert.equal((await addWorktree(repo, "agent")).branch, "agent");
});

test("a worktree whose .git git would not validate is refused with every repository and checkout intact (F107)", async (t) => {
  const { tempRoot, repo } = await linkedWorktree(t, "pi-web-worktree-invalid-");
  const { addWorktree, removeWorktree } = await loadSubject();
  const sibling = await addWorktree(repo, "sibling");
  await writeFile(path.join(sibling.path, "staged.txt"), "staged\n");
  await git(sibling.path, ["add", "staged.txt"]);
  const siblingAdmin = (await readFile(path.join(sibling.path, ".git"), "utf8")).replace(/^gitdir:\s*/, "").trim();
  const intact = async () => {
    assert.equal(await gitOut(repo, ["rev-parse", "--verify", "HEAD"]).then(Boolean), true);
    assert.equal(await gitOut(sibling.path, ["diff", "--cached", "--name-only"]), "staged.txt");
  };
  const corruptions = [
    ["names the main repository's .git", (wt) => writeFile(path.join(wt, ".git"), `gitdir: ${path.join(repo, ".git")}\n`)],
    ["names a sibling's entry", (wt) => writeFile(path.join(wt, ".git"), `gitdir: ${siblingAdmin}\n`)],
    ["is a link to a sibling's .git", async (wt) => { await rm(path.join(wt, ".git")); await symlink(path.join(sibling.path, ".git"), path.join(wt, ".git")); }],
  ];
  for (const [label, corrupt] of corruptions) {
    for (const force of [false, true]) {
      const doomed = await addWorktree(repo, `doomed-${corruptions.findIndex(([l]) => l === label)}-${force}`);
      await corrupt(doomed.path);
      await assert.rejects(removeWorktree(repo, doomed.path, force), undefined, `${label}, force ${force}`);
      assert.equal(existsSync(path.join(doomed.path, "README.md")), true, label);
      assert.deepEqual(await trashBeside(doomed.path), [], label);
      await intact();
    }
  }
  // A standalone clone with a commit of its own now stands at a registered worktree's path.
  for (const force of [false, true]) {
    const replaced = await addWorktree(repo, `replaced-${force}`);
    await rm(replaced.path, { recursive: true, force: true });
    await git(tempRoot, ["clone", "-q", repo, replaced.path]);
    await writeFile(path.join(replaced.path, "precious.txt"), "precious\n");
    await git(replaced.path, ["add", "precious.txt"]);
    await git(replaced.path, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "local only"]);
    await assert.rejects(removeWorktree(repo, replaced.path, force), /validation failed|not a \.git file/);
    assert.equal(await gitOut(replaced.path, ["log", "-1", "--format=%s"]), "local only");
    assert.equal(existsSync(path.join(replaced.path, "precious.txt")), true);
    await intact();
  }
});

test("a git status that fails is no clean answer: the checkout is refused, not moved (F107)", async (t) => {
  const { repo, linked } = await linkedWorktree(t, "pi-web-worktree-status-fails-");
  // Breaks `git status` only; `git worktree move` would still succeed.
  await git(repo, ["config", "status.showUntrackedFiles", "bogus"]);
  const { removeWorktree } = await loadSubject();
  await assert.rejects(removeWorktree(repo, linked), /untracked files mode/i);
  assert.equal(existsSync(path.join(linked, "README.md")), true);
});

test("removals in one repository run one at a time (F107)", async (t) => {
  const { repo, worktree } = await checkoutWithNodeModules(t, "pi-web-worktree-serial-", { packages: 40, filesPerPackage: 100 });
  const { removeWorktree } = await loadSubject();
  let largeDone = false;
  const large = removeWorktree(repo, worktree).then((result) => { largeDone = true; return result; });
  while (existsSync(worktree)) await new Promise((resolve) => setTimeout(resolve, 1));
  // The large checkout is moved and being deleted; even a removal that fails at once waits its turn.
  await assert.rejects(removeWorktree(repo, path.join(path.dirname(worktree), "absent")), /Not a worktree/);
  assert.equal(largeDone, true);
  assert.deepEqual(await large, {});
});

test("a removed worktree's path is no longer answered from the project cache (F107)", async (t) => {
  const { repo } = await linkedWorktree(t, "pi-web-worktree-cache-");
  const { addWorktree, removeWorktree, resolveProject } = await loadSubject();
  // The folder's name differs from its branch, so the cached answer and the inferred one differ.
  const created = await addWorktree(repo, "feature/cache");
  assert.equal((await resolveProject(created.path)).branch, "feature/cache");
  await removeWorktree(repo, created.path);
  assert.equal((await resolveProject(created.path)).branch, "feature-cache");
});

test("the main worktree is never removed, from itself or from a linked one (F107)", async (t) => {
  const { repo, linked } = await linkedWorktree(t, "pi-web-worktree-main-");
  const { removeWorktree } = await loadSubject();
  for (const cwd of [repo, linked]) {
    await assert.rejects(removeWorktree(cwd, repo), { message: "Cannot remove the main worktree" });
    await assert.rejects(removeWorktree(cwd, repo, true), { message: "Cannot remove the main worktree" });
  }
  assert.equal(existsSync(path.join(repo, "README.md")), true);
  assert.deepEqual(await readdir(path.dirname(repo)).then((names) => names.filter((n) => n.includes(".removing-"))), []);
});

test("a worktree removes itself when the caller's cwd is that worktree (F107)", async (t) => {
  const { repo, linked } = await linkedWorktree(t, "pi-web-worktree-self-");
  const { removeWorktree } = await loadSubject();
  await removeWorktree(linked, linked);
  assert.equal(existsSync(linked), false);
  assert.doesNotMatch(await gitOut(repo, ["worktree", "list", "--porcelain"]), /linked/);
});

test("a worktree with modified or untracked files, a lock or a submodule is refused and left exactly as it was (F107)", async (t) => {
  const { repo, worktree, files } = await checkoutWithNodeModules(t, "pi-web-worktree-refused-");
  const { removeWorktree, worktreeHasUncommittedFiles } = await loadSubject();
  const refused = async (pattern) => {
    await assert.rejects(removeWorktree(repo, worktree), pattern);
    assert.equal(assertWholeOrGone(worktree, files), "whole");
    assert.deepEqual(await trashBeside(worktree), []);
  };

  await writeFile(path.join(worktree, "draft.txt"), "uncommitted\n");
  await refused(/contains modified or untracked files/);
  assert.equal(worktreeHasUncommittedFiles(`'${worktree}' contains modified or untracked files, use --force to delete it`), true);
  await rm(path.join(worktree, "draft.txt"));
  await writeFile(path.join(worktree, "tracked-0.txt"), "changed\n");
  await refused(/contains modified or untracked files/);
  await git(worktree, ["checkout", "--", "tracked-0.txt"]);

  await git(repo, ["worktree", "lock", worktree]);
  await refused(/locked working tree/);
  await git(repo, ["worktree", "unlock", worktree]);

  // A gitlink staged without its submodule checked out is a change git's own check sees.
  await execFileAsync("git", ["-C", worktree, "update-index", "--add", "--cacheinfo", `160000,${await gitOut(repo, ["rev-parse", "HEAD"])},pinned`]);
  await refused(/contains modified or untracked files/);
  await git(worktree, ["rm", "-q", "--cached", "pinned"]);

  const library = path.join(path.dirname(repo), "library");
  await execFileAsync("git", ["init", library]);
  await git(library, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-m", "library"]);
  await git(worktree, ["-c", "protocol.file.allow=always", "submodule", "add", library, "lib"]);
  await git(worktree, ["commit", "-m", "add submodule"]);
  await refused(/containing submodules/);

  // Forced, the same checkout goes, and its branch keeps the commit.
  await removeWorktree(repo, worktree, true);
  assert.equal(existsSync(worktree), false);
  assert.match(await gitOut(repo, ["log", "-1", "--format=%s", "agent"]), /add submodule/);
});

test("worktrees of a submodule group under its checkout, not its git dir in .git/modules", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-submodule-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const identity = ["-c", "user.name=Pi Web Test", "-c", "user.email=pi-web-test@example.invalid", "-c", "commit.gpgsign=false"];
  const source = path.join(tempRoot, "source");
  await execFileAsync("git", ["init", source]);
  await git(source, [...identity, "commit", "--allow-empty", "-m", "initial"]);
  const parent = path.join(tempRoot, "parent");
  await execFileAsync("git", ["init", parent]);
  await git(parent, ["-c", "protocol.file.allow=always", ...identity, "submodule", "add", source, "sm"]);
  const checkout = path.join(parent, "sm");
  const linked = path.join(tempRoot, "linked");
  await git(checkout, ["worktree", "add", "-b", "feature", linked]);

  const { addWorktree, listWorktrees, resolveProject } = await loadSubject();
  assert.equal((await resolveProject(checkout)).projectRoot, checkout);
  assert.equal((await resolveProject(linked)).projectRoot, checkout);

  const listed = await listWorktrees(linked);
  assert.equal(listed.find((worktree) => worktree.isMain)?.path, checkout);

  const created = await addWorktree(linked, "created");
  assert.equal(created.path, path.join(`${checkout}-worktrees`, "created"));

  // A bare clone whose config names some other folder as core.worktree stays its
  // own root: that folder holds no `.git` pointing back, and would become a file root.
  const other = path.join(tempRoot, "other");
  await mkdir(other);
  const clone = path.join(tempRoot, "clones", "repo.git");
  await git(tempRoot, ["clone", "--bare", source, clone]);
  await git(clone, ["worktree", "add", "-b", "feature", path.join(tempRoot, "clones", "wt")]);
  await git(clone, ["config", "core.worktree", other]);
  assert.equal((await resolveProject(path.join(tempRoot, "clones", "wt"))).projectRoot, clone);
});
