import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

// pi creates a project's session directory only when it writes that project's first session file
// (earendil-works/pi#12702), and it writes none for a shell command. The wrapper writes that file
// itself, so in a project with no session yet it has to create the directory too.

const agentDir = await mkdtemp(join(tmpdir(), "pi-web-bash-first-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
test.after(() => rm(agentDir, { recursive: true, force: true }));

test("a shell command as a new project's first action writes the session file", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-bash-first-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: "faux-bash-first" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({});
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await resourceLoader.reload();
  const sessionManager = SessionManager.create(cwd);
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel("faux-bash-first"), sessionManager, settingsManager, resourceLoader });
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  const sessionFile = session.sessionFile;
  assert.ok(sessionFile);
  assert.equal(existsSync(dirname(sessionFile)), false, "the project has no session directory yet");

  const result = await wrapper.send({ type: "bash", command: "echo first" });

  assert.equal(result.exitCode, 0);
  const entries = (await readFile(sessionFile, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(entries[0].type, "session");
  assert.ok(entries.some((entry) => entry.type === "message" && entry.message.role === "bashExecution" && entry.message.command === "echo first"));
});
