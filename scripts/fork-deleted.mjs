#!/usr/bin/env node
// Keeps the upstream paths the fork deleted deleted: `check` fails while one is tracked, `resolve` removes them after
// a merge of upstream/main. The patterns come from fork-deleted.txt (paths of upstream/main) and from the `exclude`
// keys of every extensions/*/UPSTREAM and apps/*/UPSTREAM (paths of that tree, which extensions/upstream.mjs drops
// on import). During a merge `resolve` also settles what else needs no judgement: a packages/*/CHANGELOG.md takes
// upstream's side, workspace packages are pinned to their versions and the root package-lock.json is regenerated.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const usage = `Usage:
  node scripts/fork-deleted.mjs check     fail when a tracked file matches a fork-deleted pattern
  node scripts/fork-deleted.mjs resolve   after git merge --no-commit upstream/main: git rm every file that matches one,
                                          take upstream's side of each conflicted packages/*/CHANGELOG.md and,
                                          once every package.json is merged, pin workspace packages to their
                                          versions and regenerate package-lock.json`;

const lockfile = "package-lock.json";
// The files npm builds the root lockfile from: the root package.json and one per workspace (`workspaces` there).
const manifests = ["package.json", ":(glob)packages/*/package.json", ":(glob)apps/*/package.json"];
const rerun = "node scripts/fork-deleted.mjs resolve";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const command = process.argv[2];

if (command === "check") {
	const files = matchingFiles();
	if (files.length > 0) {
		console.error(`These tracked files match a fork-deleted pattern:\n${list(files)}`);
		console.error(
			"The fork deleted them from upstream: git rm them (node scripts/fork-deleted.mjs resolve), or drop the pattern from fork-deleted.txt or the UPSTREAM exclude key that lists it.",
		);
		process.exit(1);
	}
} else if (command === "resolve") {
	const files = matchingFiles();
	if (files.length > 0) {
		// --literal-pathspecs: the listed names are files, not patterns.
		execFileSync("git", ["--literal-pathspecs", "rm", "-r", "-f", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], {
			cwd: root,
			input: files.join("\0"),
		});
		console.log(`Removed ${files.length} fork-deleted file(s):\n${list(files)}`);
	}
	// Only a merge has an incoming side (MERGE_HEAD) and merged package.json files.
	const merging = spawnSync("git", ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"], { cwd: root }).status === 0;
	// The fork writes no CHANGELOG entries, so where both sides have the file upstream's is the whole answer. A side that
	// deleted it (`DU`, `UD`) decided about the package: that stays unmerged.
	const changelogs = merging
		? execFileSync("git", ["status", "--porcelain", "-z", "--untracked-files=no", "--", ":(glob)packages/*/CHANGELOG.md"], {
				cwd: root,
				encoding: "utf8",
			})
				.split("\0")
				.filter((entry) => entry.startsWith("UU ") || entry.startsWith("AA "))
				.map((entry) => entry.slice(3))
		: [];
	if (changelogs.length > 0) {
		execFileSync("git", ["--literal-pathspecs", "checkout", "--quiet", "MERGE_HEAD", "--", ...changelogs], { cwd: root });
		console.log(`Took upstream's side of ${changelogs.length} CHANGELOG(s):\n${list(changelogs)}`);
	}
	const lockfileSettled = merging && settleLockfile();
	if (files.length === 0 && changelogs.length === 0 && !lockfileSettled) console.log("Nothing to resolve.");
} else {
	console.error(usage);
	process.exit(1);
}

/**
 * Makes the root lockfile of a merge the one npm builds from the merged package.json files, and stages it. Returns
 * whether there was anything to report.
 */
function settleLockfile() {
	const conflicted = unmerged([lockfile]).length > 0;
	// A lockfile that merged cleanly can still disagree with the merged package.json files, so it is refreshed too when
	// the merge changed one of them.
	if (!conflicted && spawnSync("git", ["diff", "--cached", "--quiet", "HEAD", "--", ...manifests], { cwd: root }).status === 0) {
		return false;
	}
	const pending = unmerged(manifests);
	if (pending.length > 0) {
		console.log(`${lockfile} is not regenerated while a package.json is unmerged. Resolve these, then run ${rerun} again:`);
		console.log(list(pending));
		return true;
	}
	const pinned = pinWorkspaceVersions();
	if (pinned.length > 0) console.log(`Pinned workspace packages to the versions they have:\n${list(pinned)}`);
	// The fork's side is the base: it holds apps/web and its dependencies, which upstream's lockfile lacks. From there
	// npm changes only what the merged package.json files require; from upstream's side it would resolve all of those
	// versions anew.
	if (conflicted) execFileSync("git", ["checkout", "--quiet", "--ours", "--", lockfile], { cwd: root });
	const npm = spawnSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], {
		cwd: root,
		// stdout is only the audit and funding summary.
		stdio: ["ignore", "ignore", "inherit"],
	});
	if (npm.status !== 0) {
		// Back to what the merge left (the conflict, or the merged file), so nothing npm wrote before it failed stays.
		execFileSync("git", ["checkout", "--quiet", "--merge", "--", lockfile], { cwd: root });
		console.error(`npm install failed: ${lockfile} is ${conflicted ? "still unmerged" : "as the merge left it"}.`);
		console.error(`Fix the cause, then run ${rerun} again.`);
		process.exit(1);
	}
	if (!conflicted && spawnSync("git", ["diff", "--quiet", "--", lockfile], { cwd: root }).status === 0) return pinned.length > 0;
	execFileSync("git", ["add", "--", lockfile], { cwd: root });
	console.log(`${conflicted ? `Regenerated ${lockfile} from the fork's side` : `Refreshed the merged ${lockfile}`} with npm install.`);
	console.log("The merge commit needs PI_ALLOW_LOCKFILE_CHANGE=1.");
	return true;
}

/**
 * Pins every workspace's dependencies on workspace packages to the versions those packages have, stages the changed
 * package.json files and returns one line per changed pin. A workspace only the fork has (apps/web) keeps its pins
 * when upstream releases, and npm would then install those packages from the registry instead of linking the
 * workspaces.
 */
function pinWorkspaceVersions() {
	const workspaces = execFileSync("git", ["ls-files", "-z", "--", ...manifests], { cwd: root, encoding: "utf8" })
		.split("\0")
		.filter(Boolean)
		.map((file) => {
			const text = readFileSync(join(root, file), "utf8");
			return { file, text, manifest: JSON.parse(text) };
		});
	const versions = new Map(workspaces.map(({ manifest }) => [manifest.name, manifest.version]));
	const pinned = [];
	for (const { file, text, manifest } of workspaces) {
		const before = pinned.length;
		for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
			for (const [name, pin] of Object.entries(manifest[section] ?? {})) {
				const version = versions.get(name);
				// A pin is an exact version; `file:` and other specifiers that are not versions stay as they are.
				if (version === undefined || !/^\d/.test(pin) || pin === version) continue;
				manifest[section][name] = version;
				pinned.push(`${file}: ${name} ${pin} -> ${version}`);
			}
		}
		if (pinned.length > before) {
			// Written the way npm writes it, with the file's own indentation (tabs in packages/*, two spaces in apps/web).
			writeFileSync(join(root, file), `${JSON.stringify(manifest, null, /^[\t ]+/m.exec(text)?.[0])}\n`);
			execFileSync("git", ["add", "--", file], { cwd: root });
		}
	}
	return pinned;
}

/** One indented line per entry. */
function list(lines) {
	return lines.map((line) => `  ${line}`).join("\n");
}

/** Unmerged files among `specs`, each once. */
function unmerged(specs) {
	const output = execFileSync("git", ["diff", "--name-only", "--diff-filter=U", "-z", "--", ...specs], { cwd: root, encoding: "utf8" });
	return output.split("\0").filter(Boolean);
}

/** Tracked files (also unmerged ones) that a pattern matches, each once. */
function matchingFiles() {
	const specs = pathspecs();
	// Pathspecs of only exclusions would match every file.
	if (!specs.some((spec) => spec.startsWith(":(glob)"))) return [];
	const output = execFileSync("git", ["ls-files", "-z", "--", ...specs], { cwd: root, encoding: "utf8" });
	return [...new Set(output.split("\0").filter(Boolean))];
}

/** The git pathspecs of fork-deleted.txt and of each UPSTREAM exclude key, prefixed with that UPSTREAM's directory. */
function pathspecs() {
	const manifest = join(root, "fork-deleted.txt");
	const patterns = existsSync(manifest) ? readFileSync(manifest, "utf8").split("\n") : [];
	const specs = patterns.map((line) => line.trim()).filter((line) => line && !line.startsWith("#")).map((line) => pathspec(line, ""));
	for (const dir of upstreamDirectories()) {
		// Exit status 1 with no output: the file has no exclude key.
		const result = spawnSync("git", ["config", "-f", join(root, dir, "UPSTREAM"), "--get-all", "upstream.exclude"], {
			cwd: root,
			encoding: "utf8",
		});
		specs.push(...result.stdout.split("\n").filter(Boolean).map((pattern) => pathspec(pattern, `${dir}/`)));
	}
	return specs;
}

/** A pattern as a git glob pathspec under `prefix`: `*` stays within a directory, `**` crosses them, a directory matches everything below it, and a leading `!` keeps what it matches. */
function pathspec(pattern, prefix) {
	return pattern.startsWith("!") ? `:(exclude,glob)${prefix}${pattern.slice(1)}` : `:(glob)${prefix}${pattern}`;
}

/** extensions/<name> and apps/<name> directories with an UPSTREAM file. */
function upstreamDirectories() {
	return ["extensions", "apps"].flatMap((parent) =>
		existsSync(join(root, parent))
			? readdirSync(join(root, parent))
					.map((entry) => `${parent}/${entry}`)
					.filter((dir) => existsSync(join(root, dir, "UPSTREAM")))
			: [],
	);
}
