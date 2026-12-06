/**
 * Zero-config: what the kit applies at session start and after a run, and what
 * it leaves alone when the user already decided.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { applyBootstrap, cliFlags, kitCompactThreshold, kitThinkingLevel, missingTools, shouldCompact, shouldSelectModel } from "../../extensions/glm/bootstrap.ts";
import { DEFAULT_CONFIG, mergeConfig, type GlmConfig } from "../../extensions/glm/config.ts";
import { recommendedThinkingLevel } from "../../extensions/glm/settings.ts";
import { createState, isVirtual, VIRTUAL_MODEL_API, type GlmRuntime } from "../../extensions/glm/state.ts";
import { GLM_EXTENSION, createMockSession, echoTool, fakeGlmModel } from "../helpers/session.ts";
import { startMockZai } from "../helpers/mock-zai-server.ts";

const MAIN = "zai/glm-5.4";
const FLASH = "zai/glm-5.3-flash";
const CATALOG = ["glm-5.4", "glm-5.3-flash"];
const NONE = { model: false, thinking: false, tools: false };
const model = fakeGlmModel({ baseUrl: "http://unused" });
const virtual = { ...model, id: "glm-auto", api: VIRTUAL_MODEL_API, thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" } } as typeof model;
const flash = { ...model, id: "glm-5.3-flash" } as typeof model;
const BIG = "x".repeat(5_000);

function runtimeWith(config: GlmConfig): GlmRuntime {
	return { config, state: createState() } as unknown as GlmRuntime;
}

test("CLI flags that answer a question the kit would answer", () => {
	assert.deepEqual(cliFlags(["pi", "--model", MAIN, "--thinking", "low"]), { model: true, thinking: true, tools: false });
	assert.deepEqual(cliFlags(["pi", "--models", "zai/*", "-t", "read,bash"]), { model: true, thinking: false, tools: true });
	assert.deepEqual(cliFlags(["pi", "--model=glm-auto", "--no-tools", "-p", "hi"]), { model: true, thinking: false, tools: true });
	assert.deepEqual(cliFlags(["pi", "--tools", "read"]), { model: false, thinking: false, tools: true });
	assert.deepEqual(cliFlags(["pi", "-nt"]), { model: false, thinking: false, tools: true });
	assert.deepEqual(cliFlags(["pi", "--continue", "--no-session"]), NONE);
	assert.deepEqual(cliFlags(["pi", "--provider", "zai"]), { model: true, thinking: false, tools: false });
});

test("missing tools: registered and not active", () => {
	assert.deepEqual(missingTools(["read", "codemode", "grep"], ["read"], ["grep", "find", "ls", "codemode"]), ["grep", "codemode"]);
	assert.deepEqual(missingTools(["read"], [], ["grep", "find", "ls", "codemode"]), []);
	assert.deepEqual(missingTools(["read", "codemode"], ["read", "codemode"], ["codemode"]), []);
});

test("the router's model is selected only when nothing else chose a model", () => {
	const router = DEFAULT_CONFIG.router;
	const base = { settings: {}, flags: NONE, router, model };
	assert.equal(shouldSelectModel(base), true, "a bare start selects glm-auto");
	assert.equal(shouldSelectModel({ ...base, model: virtual }), false, "already selected");
	assert.equal(shouldSelectModel({ ...base, model: undefined }), true);
	assert.equal(shouldSelectModel({ ...base, flags: { ...NONE, model: true } }), false, "--model on the command line");
	assert.equal(shouldSelectModel({ ...base, settings: { defaultModel: "glm-5.4" } }), false, "settings name a default model");
	assert.equal(shouldSelectModel({ ...base, settings: { defaultProvider: "anthropic" } }), false, "settings name a default provider");
	assert.equal(shouldSelectModel({ ...base, router: { ...router, enabled: false } }), false, "router off");
	assert.equal(shouldSelectModel({ ...base, settings: { enabledModels: ["anthropic/*"] } }), false, "not among the enabled models");
	assert.equal(shouldSelectModel({ ...base, settings: { enabledModels: ["zai/*", MAIN] } }), true);
	assert.equal(shouldSelectModel({ ...base, settings: { enabledModels: ["ZAI/GLM-AUTO"] } }), true, "case aside");
	assert.equal(shouldSelectModel({ ...base, router: { ...router, main: "no-slash" } }), false, "no main model to place it under");
});

test("thinking level: the router's lane, else the model's top level; the settings or --thinking decide first", () => {
	assert.equal(kitThinkingLevel(virtual, DEFAULT_CONFIG, {}, NONE), "high");
	assert.equal(kitThinkingLevel(flash, DEFAULT_CONFIG, {}, NONE), "high");
	assert.equal(kitThinkingLevel(model, DEFAULT_CONFIG, {}, NONE), "high");
	assert.equal(kitThinkingLevel(model, DEFAULT_CONFIG, { modelThinkingLevels: { [MAIN]: "low" } }, NONE), undefined);
	assert.equal(kitThinkingLevel(model, DEFAULT_CONFIG, { defaultThinkingLevel: "medium" }, NONE), undefined);
	assert.equal(kitThinkingLevel(model, DEFAULT_CONFIG, {}, { ...NONE, thinking: true }), undefined);
	assert.equal(kitThinkingLevel({ ...model, provider: "anthropic" }, DEFAULT_CONFIG, {}, NONE), undefined, "not a GLM model");
	assert.equal(kitThinkingLevel(model, mergeConfig(DEFAULT_CONFIG, { setup: { thinking: false } }), {}, NONE), undefined);
	assert.equal(recommendedThinkingLevel({ ...model, thinkingLevelMap: { off: null, low: "low", high: "high" } }), "high", "a model without max gets its top level");
});

test("compaction room: the kit's threshold only where the settings set no reserve", () => {
	const wide = { ...model, contextWindow: 1_000_000, maxTokens: 131_072 };
	assert.equal(kitCompactThreshold({}, wide), 868_928);
	assert.equal(kitCompactThreshold({ compaction: { modelOverrides: { [MAIN]: { reserveTokens: 1 } } } }, wide), undefined, "a model override: pi compacts on its own");
	assert.equal(kitCompactThreshold({ compaction: { reserveTokens: 120_000 } }, wide), undefined, "a global reserve: pi compacts on its own");
	assert.equal(kitCompactThreshold({ compaction: { modelOverrides: { [FLASH]: { reserveTokens: 1 } } } }, wide), 868_928, "another model's override is not this one's");
	assert.equal(kitCompactThreshold({}, { ...model, contextWindow: 0 }), undefined);
	assert.equal(shouldCompact(868_928, 900_000), true);
	assert.equal(shouldCompact(868_928, 868_928), false);
	assert.equal(shouldCompact(868_928, null), false, "no usage estimate yet");
	assert.equal(shouldCompact(undefined, 900_000), false);
});

test("session start switches on the registered wanted tools and nothing else; a --tools flag, a child or setup off skips it", async () => {
	// The harness is never a child: a worker's `npm test` inherits the flag, and this test sets it itself below.
	delete process.env.PIKIT_SUBAGENT;
	const calls: string[][] = [];
	let active = ["read"];
	const pi = { getAllTools: () => [{ name: "read" }, { name: "codemode" }, { name: "mcp__x__y" }], getActiveTools: () => active, setActiveTools: (names: string[]) => { calls.push(names); active = names; }, getSettings: () => ({}), setModel: async () => false } as unknown as ExtensionAPI;
	const ctx = { model, modelRegistry: { find: () => undefined } };
	assert.deepEqual(await applyBootstrap(pi, ctx, runtimeWith(DEFAULT_CONFIG), "startup"), ["tools +codemode"]);
	assert.deepEqual(calls, [["read", "codemode"]]);
	assert.deepEqual(await applyBootstrap(pi, ctx, runtimeWith(DEFAULT_CONFIG), "startup"), [], "already active: nothing to do");
	const saved = { argv: process.argv, env: process.env.PIKIT_SUBAGENT };
	try {
		process.argv = [process.execPath, "pi", "--tools", "read"];
		assert.deepEqual(await applyBootstrap(pi, ctx, runtimeWith(DEFAULT_CONFIG), "startup"), []);
		process.argv = saved.argv;
		process.env.PIKIT_SUBAGENT = "1";
		assert.deepEqual(await applyBootstrap(pi, ctx, runtimeWith(DEFAULT_CONFIG), "startup"), [], "a subagent child leaves its tool set alone");
	} finally {
		process.argv = saved.argv;
		if (saved.env === undefined) delete process.env.PIKIT_SUBAGENT;
		else process.env.PIKIT_SUBAGENT = saved.env;
	}
	assert.deepEqual(await applyBootstrap(pi, ctx, runtimeWith(mergeConfig(DEFAULT_CONFIG, { setup: { enabled: false } })), "startup"), []);
});

test("integration: session start selects the router's model at high; the request follows the lane", async () => {
	const server = await startMockZai([{ text: "ok" }]);
	const mock = await createMockSession({ server, catalog: CATALOG, tools: [echoTool()], extensionPaths: [GLM_EXTENSION] });
	try {
		assert.equal(mock.session.model?.id, "glm-5.4", "pi's own pick before the start");
		await mock.session.bindExtensions({ mode: "tui" });
		assert.equal(mock.session.model?.id, "glm-auto", "the router's model selected at start");
		assert.ok(isVirtual(mock.session.model));
		assert.equal(mock.session.thinkingLevel, "high", "the lane from the kit, no settings");
		await mock.run("hello");
		assert.equal(server.requests[0].body.model, "glm-5.4", "high → main");
		const changes = mock.session.sessionManager.getEntries().filter((e) => e.type === "model_change");
		assert.equal(changes.at(-1)?.modelId, "glm-auto", "the selection recorded in the session, after pi's own first entry");
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: an explicit default model or a --model flag keeps pi's pick", async () => {
	const server = await startMockZai([{ text: "ok" }]);
	const mock = await createMockSession({ server, catalog: CATALOG, settings: { defaultModel: "glm-5.4" }, extensionPaths: [GLM_EXTENSION] });
	const saved = process.argv;
	try {
		await mock.session.bindExtensions({ mode: "tui" });
		assert.equal(mock.session.model?.id, "glm-5.4", "settings name a default: kept");
		process.argv = [process.execPath, "pi", "--model", FLASH];
		await mock.session.bindExtensions({ mode: "tui" });
		assert.equal(mock.session.model?.id, "glm-5.4", "a model flag: kept");
	} finally {
		process.argv = saved;
		mock.dispose();
		await server.close();
	}
});

test("integration: after a run past the kit's threshold the TUI session compacts; a model override hands it to pi", async () => {
	const steps = () => [
		{ toolCalls: [{ name: "echo", arguments: { text: BIG } }] },
		{ text: "done", usage: { promptTokens: 15_000, completionTokens: 5 } },
		{ text: "SUMMARY" },
	];
	// Window 40K with a 30K output limit: the kit compacts past 10K, pi on its own only past 23.6K.
	const sessionOptions = { tools: [echoTool()], model: { contextWindow: 40_000, maxTokens: 30_000 }, catalog: CATALOG, settings: { compaction: { enabled: true, keepRecentTokens: 200 } } };
	const server = await startMockZai(steps());
	const mock = await createMockSession({ server, ...sessionOptions, extensionPaths: [GLM_EXTENSION] });
	try {
		await mock.session.bindExtensions({ mode: "tui" });
		await mock.run("echo something");
		await afterRun(mock, true);
		assert.ok(server.requests.length >= 3, `the summary request went out (${server.requests.length} requests)`);
		assert.ok(mock.session.sessionManager.getEntries().some((e) => e.type === "compaction"), "compacted at the end of the run");
	} finally {
		mock.dispose();
		await server.close();
	}
	const own = await startMockZai(steps());
	const overridden = await createMockSession({ server: own, ...sessionOptions, settings: { ...sessionOptions.settings, compaction: { ...sessionOptions.settings.compaction, modelOverrides: { [MAIN]: { reserveTokens: 4_000 } } } }, extensionPaths: [GLM_EXTENSION] });
	try {
		await overridden.session.bindExtensions({ mode: "tui" });
		assert.equal(overridden.session.model?.id, "glm-auto", "the extension is live in this session too");
		await overridden.run("echo something");
		await afterRun(overridden, false);
		assert.equal(own.requests.length, 2, "no summary request: pi's own threshold decides");
		assert.equal(overridden.session.sessionManager.getEntries().some((e) => e.type === "compaction"), false);
	} finally {
		overridden.dispose();
		await own.close();
	}
});

/** Compaction starts once the run settles; wait for its entry, or for quiet when none is expected. */
async function afterRun(mock: { session: { sessionManager: { getEntries(): Array<{ type: string }> }; waitForIdle(): Promise<void> } }, compaction: boolean): Promise<void> {
	for (let i = 0; i < 150; i++) {
		await mock.session.waitForIdle();
		if (mock.session.sessionManager.getEntries().some((e) => e.type === "compaction") === compaction) {
			if (!compaction && i < 5) break;
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
