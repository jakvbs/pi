// Vitest globalSetup of every package config: a test run started directly (`vitest --run test/x.test.ts` from a package
// root, as AGENTS.md tells agents to) gets the parts of ./test.sh's environment that keep it safe and make it test the
// checkout it runs in. The caller's shell is otherwise kept: API keys that opt in to e2e tests, PATH, TMPDIR.
//
// Vitest starts its workers after globalSetup, so they and the processes they spawn inherit this environment. The
// Vitest main process itself has already started with the caller's; it only transforms and serves the test files.
// Under ./test.sh every step is a no-op except the HOME, which nests inside the script's throwaway TMPDIR: one code
// path, and no marker of an "already isolated" run that a caller could set by accident.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const checkout = fileURLToPath(new URL("..", import.meta.url));

// Inherited overrides that take precedence over HOME for pi's data and for tools the tests spawn (git).
const DATA_DIR_OVERRIDES = [
	"PI_CODING_AGENT_DIR",
	"PI_CODING_AGENT_SESSION_DIR",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
];

// NODE_OPTIONS options that load a module into every Node process inheriting the variable, before its own code.
const PRELOAD_OPTIONS = ["--import", "--require", "-r", "--loader", "--experimental-loader"];

export default function setup() {
	// Local model servers are off, as under ./test.sh. packages/ai/test/stream.test.ts and context-overflow.test.ts
	// otherwise run `ollama pull gpt-oss:20b` (a download of many gigabytes) and `ollama serve` wherever ollama is
	// installed, and probe LM Studio and llama.cpp on localhost. They skip those tests when PI_NO_LOCAL_LLM is set to
	// anything, so there is no value that turns them on: PI_TEST_LOCAL_LLM=1 opts in by leaving the variable as the
	// caller has it. A caller that sets PI_NO_LOCAL_LLM (./test.sh) therefore wins over the opt-in.
	if (process.env.PI_TEST_LOCAL_LLM !== "1") process.env.PI_NO_LOCAL_LLM = "1";

	// FORCE_COLOR is removed, as under ./test.sh. An agent shell exports it, chalk then colours although the worker's
	// stdout is a pipe, and tests that search rendered text for a phrase fail on the escape codes inside it
	// (packages/coding-agent/test/edit-tool-no-full-redraw.test.ts: the diff inverts the changed words).
	delete process.env.FORCE_COLOR;

	// A preload from outside this checkout is removed from NODE_OPTIONS. A shell inside a pi session carries
	// `--import <main checkout>/packages/coding-agent/src/experimental/source-resolver.ts`, which resolves every
	// natively imported `@earendil-works/*` to that checkout's source. In another worktree the tests' child processes
	// (packages/ai/test/lazy-module-load.test.ts) and native imports inside a worker (extension loading) then ran the
	// main checkout's packages. Vitest's own resolution (the aliases) is not affected, nor is a child started with
	// this checkout's resolver on its command line.
	const nodeOptions = process.env.NODE_OPTIONS;
	if (nodeOptions !== undefined) {
		const { kept, dropped } = withoutForeignPreloads(nodeOptions, checkout, process.cwd());
		if (dropped.length > 0) {
			if (kept === "") delete process.env.NODE_OPTIONS;
			else process.env.NODE_OPTIONS = kept;
			// Said aloud, because the caller asked for it: a debugger that attaches through NODE_OPTIONS is dropped too.
			console.error(`test-env: the tests run without ${dropped.join(" ")} (NODE_OPTIONS): a file outside this checkout`);
		}
	}

	// Kept, because no test result changes with them: NO_COLOR, TERM and COLORTERM; NODE_ENV (Vitest sets "test" only
	// when it is unset); and what a shell inside a pi session exports (PI_MODEL, PI_PROVIDER, PI_SESSION_ID,
	// PI_SESSION_FILE, PI_REASONING_LEVEL, PI_MONO_REPO).

	// The only way out of the temporary HOME, for a run that needs the real one by design: an e2e test whose
	// credentials live there (packages/ai/test/oauth.ts reads and refreshes ~/.pi/agent/auth.json, AWS_PROFILE reads
	// ~/.aws, Vertex reads gcloud's application default credentials).
	if (process.env.PI_TEST_REAL_HOME === "1") return;
	// Tests run pi's own code, which keeps sessions, settings and credentials under HOME: a test started directly
	// wrote into the real ~/.pi/agent (agent-session-runtime.test.ts left its session files there).
	const home = mkdtempSync(join(tmpdir(), "pi-test-home-"));
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	for (const name of DATA_DIR_OVERRIDES) delete process.env[name];
	return () => rmSync(home, { recursive: true, force: true });
}

/**
 * Removes from a NODE_OPTIONS value the preloads of files outside `root`. Everything else is kept as written: other
 * options, preloads of files inside `root`, and preloads named by package or `data:` URL (they name no file; a package
 * resolves from the working directory's node_modules).
 */
export function withoutForeignPreloads(nodeOptions, root, cwd) {
	const tokens = splitNodeOptions(nodeOptions);
	const kept = [];
	const dropped = [];
	for (let index = 0; index < tokens.length; index++) {
		const { raw, value } = tokens[index];
		const equals = value.indexOf("=");
		if (!PRELOAD_OPTIONS.includes(equals === -1 ? value : value.slice(0, equals))) {
			kept.push(raw);
			continue;
		}
		// `--import=target` is one token, `--import target` two.
		const separate = equals === -1 ? tokens[index + 1] : undefined;
		const target = equals === -1 ? separate?.value : value.slice(equals + 1);
		const option = separate ? `${raw} ${separate.raw}` : raw;
		if (separate) index++;
		(target !== undefined && isFileOutside(target, root, cwd) ? dropped : kept).push(option);
	}
	return { kept: kept.join(" "), dropped };
}

/** Splits like Node: spaces separate, double quotes group, a backslash inside quotes takes the next character. */
function splitNodeOptions(text) {
	const tokens = [];
	let index = 0;
	while (index < text.length) {
		if (text[index] === " ") {
			index++;
			continue;
		}
		const start = index;
		let value = "";
		let quoted = false;
		for (; index < text.length && (quoted || text[index] !== " "); index++) {
			if (text[index] === '"') quoted = !quoted;
			else if (text[index] === "\\" && quoted) value += text[++index] ?? "";
			else value += text[index];
		}
		tokens.push({ raw: text.slice(start, index), value });
	}
	return tokens;
}

function isFileOutside(target, root, cwd) {
	let file;
	if (target.startsWith("file:")) file = fileURLToPath(target);
	else if (isAbsolute(target) || /^\.\.?[\\/]/.test(target)) file = resolve(cwd, target);
	else return false;
	const fromRoot = relative(realPath(root), realPath(file));
	return fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot);
}

/** The path behind symbolic links (macOS: /var is /private/var), or the path itself when nothing is there. */
function realPath(path) {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}
