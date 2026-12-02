// What regenerating the root package-lock.json takes, shared by the two scripts that do it: scripts/fork-deleted.mjs
// after a merge of upstream/main and extensions/upstream.mjs after an import into an app that is an npm workspace.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const lockfile = "package-lock.json";
// The files npm builds the root lockfile from: the root package.json and one per workspace (`workspaces` there).
export const manifests = ["package.json", ":(glob)packages/*/package.json", ":(glob)apps/*/package.json"];

/** Runs npm's lockfile-only install in `root` and returns whether it succeeded. npm's errors go to stderr. */
export function regenerateLockfile(root) {
	const npm = spawnSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], {
		cwd: root,
		// stdout is only the audit and funding summary.
		stdio: ["ignore", "ignore", "inherit"],
	});
	return npm.status === 0;
}

/**
 * Pins the dependencies on workspace packages to the versions those packages have, in every workspace's package.json
 * or in `only`, stages the changed files and returns one line per changed pin. A workspace only the fork has
 * (apps/web) keeps its pins when upstream releases, and an import can bring the pins of a pi release the fork does
 * not have; npm would then install those packages from the registry instead of linking the workspaces.
 */
export function pinWorkspaceVersions(root, only) {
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
		if (only !== undefined && file !== only) continue;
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
