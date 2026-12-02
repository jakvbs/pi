import {
  BackgroundTaskManager,
  createBashToolDefinition,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  getAgentDir,
  type BashOperations,
  type InlineExtension,
  type LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";

const HOST_EXTENSION_NAME = "pi-web-project-command-environment";
const HOST_EXTENSION_PATH = `<inline:${HOST_EXTENSION_NAME}>`;
// Its own extension, so a user's `powershell` or `bash` replaces only the tool it names.
const POWERSHELL_HOST_EXTENSION_NAME = "pi-web-project-command-powershell";
const POWERSHELL_HOST_EXTENSION_PATH = `<inline:${POWERSHELL_HOST_EXTENSION_NAME}>`;
// Pi's own abort path settles well within this once the process tree is gone.
const ABORT_SETTLE_GRACE_MS = 1000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/**
 * The shell tool's description and schema say whether it can move commands to the background, and
 * the tool is registered while the services are built, before the session that owns the manager
 * exists. The registered definition is built with this stand-in so it says what `execute` does with
 * the session's manager; nothing is ever registered on it.
 */
const DESCRIPTION_BACKGROUND_TASKS = new BackgroundTaskManager();

type ProjectShellSettings = {
  getShellCommandPrefix(): string | undefined;
  getShellPath(): string | undefined;
};

type ProjectCommandBashOperationsOptions = {
  abortSettleGraceMs?: number;
  agentBinDir?: string;
  baseEnvironment?: NodeJS.ProcessEnv;
  localOperations?: BashOperations;
  platform?: NodeJS.Platform;
  shellPath?: string;
};

type BashExecResult = Awaited<ReturnType<BashOperations["exec"]>>;

/**
 * The session's background tasks. The session is created after the extension factories run, so a
 * getter, read when a command runs; without it a quiet command is stopped, as without pi's manager.
 */
type BackgroundTasksGetter = () => BackgroundTaskManager | undefined;

const HOST_RUNTIME_VARIABLES = new Set([
  "PORT",
  "NODE_ENV",
  // The browser login password guards this server; commands run on behalf of
  // a project (and the model reading their output) have no use for it.
  "PI_WEB_PASSWORD",
  // Host runtime color forcing (e.g. from npm/Next.js dev or an outer agent shell)
  // injects ANSI escape codes into non-TTY child output.
  "FORCE_COLOR",
  // Internal markers passed by dev-fork.js so child environments can strip the
  // dev server's preload flag and checkout bin directories.
  "PI_WEB_FORK_NODE_OPTION",
  "PI_WEB_HOST_BIN_DIRS",
]);

const PRELOAD_OPTIONS = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader"]);
const SOURCE_RESOLVER_SUFFIX = "/packages/coding-agent/src/experimental/source-resolver.ts";

export type SanitizeProjectCommandEnvironmentOptions = {
  serverBinDirs?: readonly string[];
};

type NodeOptionEntry = {
  raw: string;
  flag: string;
  target: string | undefined;
};

function isHostRuntimeVariable(name: string, platform: NodeJS.Platform): boolean {
  const comparableName = platform === "win32" ? name.toUpperCase() : name;
  return HOST_RUNTIME_VARIABLES.has(comparableName) || comparableName.startsWith("NEXT_");
}

function findEnvironmentKey(
  environment: NodeJS.ProcessEnv,
  targetName: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") {
    return Object.prototype.hasOwnProperty.call(environment, targetName) ? targetName : undefined;
  }
  const upper = targetName.toUpperCase();
  return Object.keys(environment).find((name) => name.toUpperCase() === upper);
}

/** Splits like Node: whitespace separates, double quotes group, a backslash inside quotes escapes the next character. */
function splitNodeOptions(text: string): Array<{ raw: string; value: string }> {
  const tokens: Array<{ raw: string; value: string }> = [];
  let index = 0;
  while (index < text.length) {
    if (/\s/.test(text[index])) {
      index++;
      continue;
    }
    const start = index;
    let value = "";
    let quoted = false;
    for (; index < text.length && (quoted || !/\s/.test(text[index])); index++) {
      if (text[index] === '"') quoted = !quoted;
      else if (text[index] === "\\" && quoted) value += text[++index] ?? "";
      else value += text[index];
    }
    tokens.push({ raw: text.slice(start, index), value });
  }
  return tokens;
}

function parseNodeOptions(text: string): NodeOptionEntry[] {
  const tokens = splitNodeOptions(text);
  const entries: NodeOptionEntry[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const { raw, value } = tokens[index];
    const equals = value.indexOf("=");
    const flag = equals === -1 ? value : value.slice(0, equals);
    if (!PRELOAD_OPTIONS.has(flag)) {
      entries.push({ raw, flag, target: undefined });
      continue;
    }
    const separate = equals === -1 ? tokens[index + 1] : undefined;
    const target = equals === -1 ? separate?.value : value.slice(equals + 1);
    const optionRaw = separate ? `${raw} ${separate.raw}` : raw;
    if (separate) index++;
    entries.push({ raw: optionRaw, flag, target });
  }
  return entries;
}

function resolverRepoRoot(target: string, platform: NodeJS.Platform): string | undefined {
  let filePath = target;
  if (filePath.toLowerCase().startsWith("file://")) {
    try {
      filePath = decodeURIComponent(new URL(filePath).pathname);
    } catch {
      return undefined;
    }
    if (platform === "win32" && /^\/[A-Za-z]:\//.test(filePath)) {
      filePath = filePath.slice(1);
    }
  }
  const normalized = filePath.replaceAll("\\", "/");
  if (!normalized.toLowerCase().endsWith(SOURCE_RESOLVER_SUFFIX)) return undefined;
  return normalized.slice(0, normalized.length - SOURCE_RESOLVER_SUFFIX.length);
}

function matchesForkNodeOption(entry: NodeOptionEntry, forkEntries: readonly NodeOptionEntry[]): boolean {
  return forkEntries.some((forkEntry) => (
    forkEntry.target !== undefined
      ? entry.flag === forkEntry.flag && entry.target === forkEntry.target
      : entry.raw === forkEntry.raw
  ));
}

function normalizePathEntry(entry: string, platform: NodeJS.Platform): string {
  const normalized = entry.replaceAll("\\", "/").replace(/\/+$/, "");
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function addCheckoutBinDirs(binDirs: Set<string>, repoRoot: string, platform: NodeJS.Platform): void {
  for (const suffix of ["/apps/web/node_modules/.bin", "/apps/node_modules/.bin", "/node_modules/.bin"]) {
    binDirs.add(normalizePathEntry(`${repoRoot}${suffix}`, platform));
  }
}

export function sanitizeProjectCommandEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  options?: SanitizeProjectCommandEnvironmentOptions,
): NodeJS.ProcessEnv {
  const environment = { ...baseEnvironment };
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const forkNodeOptionKey = findEnvironmentKey(baseEnvironment, "PI_WEB_FORK_NODE_OPTION", platform);
  const forkNodeOption = forkNodeOptionKey ? baseEnvironment[forkNodeOptionKey] : undefined;
  const hostBinDirsKey = findEnvironmentKey(baseEnvironment, "PI_WEB_HOST_BIN_DIRS", platform);
  const hostBinDirsValue = hostBinDirsKey ? baseEnvironment[hostBinDirsKey] : undefined;

  const hostBinDirs = new Set<string>();
  for (const dir of options?.serverBinDirs ?? []) {
    if (dir) hostBinDirs.add(normalizePathEntry(dir, platform));
  }
  if (hostBinDirsValue) {
    for (const dir of hostBinDirsValue.split(pathDelimiter)) {
      if (dir) hostBinDirs.add(normalizePathEntry(dir, platform));
    }
  }
  const npmPackageNameKey = findEnvironmentKey(baseEnvironment, "npm_package_name", platform);
  const npmPackageJsonKey = findEnvironmentKey(baseEnvironment, "npm_package_json", platform);
  const npmPackageJson = npmPackageJsonKey ? baseEnvironment[npmPackageJsonKey] : undefined;
  if (npmPackageNameKey && baseEnvironment[npmPackageNameKey] === "@agegr/pi-web" && npmPackageJson) {
    const normalizedPkg = npmPackageJson.replaceAll("\\", "/");
    if (normalizedPkg.toLowerCase().endsWith("/package.json")) {
      const webRoot = normalizedPkg.slice(0, -"/package.json".length);
      hostBinDirs.add(normalizePathEntry(`${webRoot}/node_modules/.bin`, platform));
      if (webRoot.toLowerCase().endsWith("/apps/web")) {
        addCheckoutBinDirs(hostBinDirs, webRoot.slice(0, -"/apps/web".length), platform);
      }
    }
  }

  for (const name of Object.keys(environment)) {
    if (isHostRuntimeVariable(name, platform)) delete environment[name];
  }

  const forkEntries = forkNodeOption ? parseNodeOptions(forkNodeOption) : [];
  for (const entry of forkEntries) {
    if (entry.target) {
      const repoRoot = resolverRepoRoot(entry.target, platform);
      if (repoRoot) addCheckoutBinDirs(hostBinDirs, repoRoot, platform);
    }
  }

  const nodeOptionsKey = findEnvironmentKey(environment, "NODE_OPTIONS", platform);
  const nodeOptionsValue = nodeOptionsKey ? environment[nodeOptionsKey] : undefined;
  if (nodeOptionsKey && nodeOptionsValue !== undefined) {
    const entries = parseNodeOptions(nodeOptionsValue);
    const kept: string[] = [];
    for (const entry of entries) {
      const repoRoot = entry.target ? resolverRepoRoot(entry.target, platform) : undefined;
      if (repoRoot) addCheckoutBinDirs(hostBinDirs, repoRoot, platform);
      if (repoRoot !== undefined || matchesForkNodeOption(entry, forkEntries)) continue;
      kept.push(entry.raw);
    }
    if (kept.length !== entries.length) {
      if (kept.length === 0) delete environment[nodeOptionsKey];
      else environment[nodeOptionsKey] = kept.join(" ");
    }
  }

  if (hostBinDirs.size > 0) {
    const pathKey = findEnvironmentKey(environment, "PATH", platform);
    const currentPath = pathKey ? environment[pathKey] : undefined;
    if (pathKey && currentPath !== undefined) {
      const entries = currentPath.split(pathDelimiter);
      const kept = entries.filter((entry) => !entry || !hostBinDirs.has(normalizePathEntry(entry, platform)));
      if (kept.length !== entries.length) {
        environment[pathKey] = kept.join(pathDelimiter);
      }
    }
  }

  return environment;
}

function withAgentBinDirectory(
  environment: NodeJS.ProcessEnv,
  agentBinDir: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const pathKey = platform === "win32"
    ? Object.keys(environment).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
    : "PATH";
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const currentPath = environment[pathKey] ?? "";
  const pathEntries = currentPath.split(pathDelimiter).filter(Boolean);
  if (!pathEntries.includes(agentBinDir)) {
    environment[pathKey] = [agentBinDir, currentPath].filter(Boolean).join(pathDelimiter);
  }
  return environment;
}

export function createProjectCommandBashOperations(
  options: ProjectCommandBashOperationsOptions = {},
): BashOperations {
  const {
    abortSettleGraceMs = ABORT_SETTLE_GRACE_MS,
    agentBinDir = join(getAgentDir(), "bin"),
    baseEnvironment = process.env,
    localOperations = createLocalBashOperations({ shellPath: options.shellPath }),
    platform = process.platform,
  } = options;

  return {
    exec(command, cwd, executionOptions) {
      const environment = withAgentBinDirectory(
        sanitizeProjectCommandEnvironment(executionOptions.env ?? baseEnvironment, platform),
        agentBinDir,
        platform,
      );
      const { onData, signal, timeout } = executionOptions;
      let released = false;
      const execution = localOperations.exec(command, cwd, {
        ...executionOptions,
        env: environment,
        // Callers finalize their output once the command is released; a
        // survivor must not append to it afterwards.
        onData: (data) => {
          if (!released) onData(data);
        },
      });
      // Pi rejects any other timeout before it starts the command.
      const timeoutMs = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
        ? timeout * 1000
        : undefined;
      if (!signal && timeoutMs === undefined) return execution;

      // On Stop or a timeout, pi kills the shell's process tree but then keeps
      // reading until every inherited stdout/stderr handle falls idle. A
      // descendant the kill cannot reach (its own session on POSIX, an orphan
      // `taskkill /T` misses on Windows) can keep writing and hold the tool
      // call, and with it Stop and any steering, until the script ends on its
      // own (#647). The errors are pi's own, so the bash tool reports them as
      // "Command aborted" and "Command timed out".
      return new Promise<BashExecResult>((resolve, reject) => {
        const timers: ReturnType<typeof setTimeout>[] = [];
        const release = () => {
          released = true;
          for (const timer of timers) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const releaseAfter = (delayMs: number, error: Error) => {
          timers.push(setTimeout(() => {
            release();
            reject(error);
          }, Math.min(delayMs, MAX_TIMER_DELAY_MS)));
        };
        const onAbort = () => releaseAfter(abortSettleGraceMs, new Error("aborted"));
        if (timeoutMs !== undefined) {
          releaseAfter(timeoutMs + abortSettleGraceMs, new Error(`timeout:${timeout}`));
        }
        execution.then((result) => {
          release();
          resolve(result);
        }, (error: unknown) => {
          release();
          reject(error);
        });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

export function createProjectCommandBashExtension(options: {
  cwd: string;
  settings: ProjectShellSettings;
  getBackgroundTasks?: BackgroundTasksGetter;
}): InlineExtension {
  return {
    name: HOST_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      const displayDefinition = createBashToolDefinition(options.cwd, {
        backgroundTasks: options.getBackgroundTasks ? DESCRIPTION_BACKGROUND_TASKS : undefined,
      });
      pi.registerTool({
        ...displayDefinition,
        // This stands in for pi's built-in bash, so like it, it is active only when named:
        // by `defaultTools` (pi's default list names it), a preset or `set_tools`. Otherwise
        // pi turns it on at every start and reload, as it does any extension tool, whatever
        // `defaultTools` leaves out (#1235).
        defaultActive: false,
        execute(toolCallId, params, signal, onUpdate, context) {
          const executionDefinition = createBashToolDefinition(options.cwd, {
            commandPrefix: options.settings.getShellCommandPrefix(),
            operations: createProjectCommandBashOperations({
              shellPath: options.settings.getShellPath(),
            }),
            backgroundTasks: options.getBackgroundTasks?.(),
          });
          return executionDefinition.execute(toolCallId, params, signal, onUpdate, context);
        },
      });
    },
  };
}

/**
 * pi's built-in `powershell` runs commands with the server's whole environment, as its
 * `bash` does; this stands in for it with the same sanitized operations (ADR 0001). pi
 * registers `powershell` on every platform and resolves the PowerShell executable only
 * when a command runs, so this needs no platform check either.
 */
export function createProjectCommandPowerShellExtension(options: {
  cwd: string;
  getBackgroundTasks?: BackgroundTasksGetter;
}): InlineExtension {
  return {
    name: POWERSHELL_HOST_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.registerTool({
        ...createPowerShellToolDefinition(options.cwd, {
          backgroundTasks: options.getBackgroundTasks ? DESCRIPTION_BACKGROUND_TASKS : undefined,
        }),
        // Active only when named (`defaultTools`, the PowerShell switch, a preset), as pi's own is (#1235).
        defaultActive: false,
        execute(toolCallId, params, signal, onUpdate, context) {
          const executionDefinition = createPowerShellToolDefinition(options.cwd, {
            operations: createProjectCommandBashOperations({
              localOperations: createLocalPowerShellOperations(),
            }),
            backgroundTasks: options.getBackgroundTasks?.(),
          });
          return executionDefinition.execute(toolCallId, params, signal, onUpdate, context);
        },
      });
    },
  };
}

/** Drop a host extension when a user extension loaded before it already owns its tool. */
function preferUserToolExtension(base: LoadExtensionsResult, hostPath: string, toolName: string): LoadExtensionsResult {
  const hostExtensionIndex = base.extensions.findIndex((extension) => extension.path === hostPath);
  if (hostExtensionIndex < 0) return base;

  const userToolOwner = base.extensions
    .slice(0, hostExtensionIndex)
    .find((extension) => extension.tools.has(toolName));
  if (!userToolOwner) return base;

  return {
    ...base,
    extensions: base.extensions.filter((_, index) => index !== hostExtensionIndex),
    errors: base.errors.filter((error) => !(
      error.path === hostPath
      && error.error === `Tool "${toolName}" conflicts with ${userToolOwner.path}`
    )),
  };
}

export function preferUserBashExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  return preferUserToolExtension(base, HOST_EXTENSION_PATH, "bash");
}

export function preferUserPowerShellExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  return preferUserToolExtension(base, POWERSHELL_HOST_EXTENSION_PATH, "powershell");
}
