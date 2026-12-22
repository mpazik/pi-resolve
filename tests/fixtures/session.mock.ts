import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  AgentSessionRuntime, createAgentSession, DefaultResourceLoader, ModelRuntime,
  SessionManager, SettingsManager, type CreateAgentSessionRuntimeFactory, type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools, InMemoryCredentialStore, InMemoryModelsStore,
  type Context, type FauxResponseStep,
} from "@earendil-works/pi-ai";
import piResolve from "../../src/pi-resolve.ts";
import { createWorkspace } from "./workspace.mock.ts";

/** Real SDK/resources/processes. Only the model response is synthetic. */
export async function createHarness(t: TestContext, options: {
  files?: Record<string, string>;
  globalSettings?: string;
  projectSettings?: string;
  extensions?: ExtensionFactory[];
  persist?: boolean;
} = {}) {
  const workspace = await createWorkspace({ prefix: "pi-resolve-sdk-" });
  const { root } = workspace;
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const cleanup: (() => void)[] = [];
  t.after(async () => {
    try {
      for (const dispose of cleanup.reverse()) dispose();
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await workspace[Symbol.asyncDispose]();
    }
  });
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir);
  await workspace.writeFiles({
    ...Object.fromEntries(Object.entries(options.files ?? {}).map(([path, content]) => [join("project", path), content])),
    ...(options.globalSettings === undefined ? {} : { "agent/pi-resolve.json": options.globalSettings }),
    ...(options.projectSettings === undefined ? {} : { "project/.pi/pi-resolve.json": options.projectSettings }),
  });
  const faux = fauxProvider({ tokensPerSecond: Infinity });
  const requests: Context[] = [];
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  cleanup.push(() => modelRuntime.unregisterProvider(faux.provider.id));
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false }, retry: { enabled: false },
  });
  let resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    extensionFactories: [piResolve, ...(options.extensions ?? [])],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  let sessionManager = options.persist
    ? SessionManager.create(cwd, join(root, "sessions"))
    : SessionManager.inMemory(cwd);
  let { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, settingsManager,
    model: faux.getModel(), resourceLoader, sessionManager,
    noTools: "builtin",
  });
  cleanup.push(() => session.dispose());
  const errors: unknown[] = [];
  await session.bindExtensions({ onError: (error) => errors.push(error) });
  t.after(() => assert.deepEqual(errors, [], "extension errors"));
  function queue(response: FauxResponseStep = fauxAssistantMessage("OK")) {
    faux.appendResponses([async (context, options, state, model) => {
      requests.push({
        systemPrompt: getCurrentSystemPrompt(context.messages),
        messages: structuredClone(context.messages),
        tools: getCurrentTools(context.messages).map(({ name, description, parameters }) => ({ name, description, parameters: structuredClone(parameters) })),
      });
      return typeof response === "function" ? response(context, options, state, model) : response;
    }]);
  }
  return {
    cwd, agentDir, requests, queue,
    get session() { return session; },
    get sessionManager() { return sessionManager; },
    get resourceLoader() { return resourceLoader; },
    /** Use Pi's real replacement owner, not SessionManager mutation on a live agent. */
    lifecycle() {
      const createRuntime: CreateAgentSessionRuntimeFactory = async (target) => {
        const loader = new DefaultResourceLoader({
          cwd: target.cwd, agentDir: target.agentDir, settingsManager,
          extensionFactories: [piResolve, ...(options.extensions ?? [])],
        });
        await loader.reload();
        assert.deepEqual(loader.getExtensions().errors, []);
        const result = await createAgentSession({
          ...target, modelRuntime, settingsManager, model: faux.getModel(),
          resourceLoader: loader, noTools: "builtin",
        });
        resourceLoader = loader;
        return {
          ...result, diagnostics: [],
          services: { cwd: target.cwd, agentDir: target.agentDir, modelRuntime,
            settingsManager, resourceLoader: loader, diagnostics: [] },
        };
      };
      const runtime = new AgentSessionRuntime(session, {
        cwd, agentDir, modelRuntime, settingsManager, resourceLoader, diagnostics: [],
      }, createRuntime);
      runtime.setRebindSession(async (replacement) => {
        session = replacement;
        sessionManager = replacement.sessionManager;
        await replacement.bindExtensions({ onError: (error) => errors.push(error) });
      });
      return runtime;
    },
    async prompt(text: string) {
      queue();
      await session.prompt(text);
      const last = session.messages.at(-1);
      assert.equal(last?.role, "assistant");
      if (last?.role === "assistant") {
        assert.equal(last.stopReason, "stop", last.errorMessage ?? "turn must complete");
        assert.deepEqual(last.content, [{ type: "text", text: "OK" }]);
      }
      assert.equal(faux.getPendingResponseCount(), 0);
      return requests.at(-1)!;
    },
  };
}

/** Pi sends the system prompt as a leading message. */
export function contextTexts(context: Context): string[] {
  return context.messages.filter(({ role }) => role !== "system").flatMap((message) => typeof message.content === "string"
    ? [message.content]
    : message.content.flatMap((block) => block.type === "text" ? [block.text] : []));
}
