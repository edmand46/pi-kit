/**
 * Router: the virtual model picks a physical model per request — lane on the
 * first request of a turn, sticky continuation, the other model after a quota
 * error, the summary model for `direct` — and the other glm modules stay
 * active under it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { recommendedSettings } from "../../extensions/glm/command.ts";
import { DEFAULT_CONFIG, mergeConfig } from "../../extensions/glm/config.ts";
import { chooseRoute, editedThisTurn, isQuotaFailure, parseModelRef, refOf, type FindModel } from "../../extensions/glm/router.ts";
import { createState, isGlm, isVirtual, noteModel, routedModel, VIRTUAL_MODEL_API } from "../../extensions/glm/state.ts";
import { CONTINUE_TEXT } from "../../extensions/glm/continue.ts";
import { GLM_EXTENSION, createMockSession, echoTool, fakeGlmModel } from "../helpers/session.ts";
import { lastMessageText, startMockZai } from "../helpers/mock-zai-server.ts";

const MAIN = fakeGlmModel({ baseUrl: "http://unused", id: "glm-5.4" });
const FLASH = fakeGlmModel({ baseUrl: "http://unused", id: "glm-5.3-flash" });
const catalog: FindModel = (ref) => [MAIN, FLASH].find((m) => m.provider === ref.provider && m.id === ref.id);
const router = DEFAULT_CONFIG.router;

const failed = (model: typeof MAIN, errorMessage: string, thinkingLevel: "high" | "low" = "high"): AssistantMessage =>
	({ role: "assistant", content: [], stopReason: "error", errorMessage, thinkingLevel, timestamp: 0 }) as unknown as AssistantMessage;

const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 }) as Message;
const editResult = (isError = false): Message =>
	({ role: "toolResult", toolCallId: "c1", toolName: "edit", content: [{ type: "text", text: "ok" }], isError, timestamp: 0 }) as unknown as Message;

function routeOf(input: Parameters<typeof chooseRoute>[0], config = router) {
	const route = chooseRoute(input, config, catalog);
	return `${route.model.id}:${route.thinkingLevel}`;
}

test("parseModelRef splits on the first slash; the id may contain slashes", () => {
	assert.deepEqual(parseModelRef("zai/glm-5.4"), { provider: "zai", id: "glm-5.4" });
	assert.deepEqual(parseModelRef("openrouter/zai/glm-5.4"), { provider: "openrouter", id: "zai/glm-5.4" });
	assert.equal(parseModelRef("glm-5.4"), undefined);
	assert.equal(parseModelRef("zai/"), undefined);
	assert.equal(parseModelRef("/glm-5.4"), undefined);
	assert.deepEqual(refOf(MAIN), { provider: "zai", id: "glm-5.4" });
});

test("a quota failure is about the model's allowance; overloads and overflows are not", () => {
	assert.equal(isQuotaFailure(failed(MAIN, "429 Too Many Requests")), true);
	assert.equal(isQuotaFailure(failed(MAIN, "Error code: 1113 - Insufficient balance")), true);
	assert.equal(isQuotaFailure(failed(MAIN, "Rate limit reached for model glm-5.4. Please try again in 20s.")), true);
	assert.equal(isQuotaFailure(failed(MAIN, "503 Service Unavailable")), false);
	assert.equal(isQuotaFailure(failed(MAIN, "Request timed out.")), false);
	assert.equal(isQuotaFailure(failed(MAIN, "This model's maximum context length is 128000 tokens")), false);
	assert.equal(isQuotaFailure(failed(MAIN, "")), false);
	assert.equal(isQuotaFailure({ role: "assistant" } as AssistantMessage), false);
});

test("editedThisTurn looks at successful edit or write results since the last user message", () => {
	assert.equal(editedThisTurn([user("a"), editResult()]), true);
	assert.equal(editedThisTurn([user("a"), editResult(true)]), false);
	assert.equal(editedThisTurn([editResult(), user("a")]), false, "an edit before the prompt does not count");
	assert.equal(editedThisTurn([user("a"), { ...editResult(), toolName: "read" } as Message]), false);
	assert.equal(editedThisTurn([]), false);
});

test("the first request of a turn follows the lane: low → flash, high → main", () => {
	assert.equal(routeOf({ reason: "user", thinkingLevel: "low", messages: [] }), "glm-5.3-flash:low");
	assert.equal(routeOf({ reason: "user", thinkingLevel: "high", messages: [] }), "glm-5.4:high");
	assert.equal(routeOf({ reason: "continuation", thinkingLevel: "high", messages: [] }), "glm-5.4:high", "no previous response: the lane");
});

test("continuation stays on the model that answered, whatever the lane says", () => {
	const previous = { model: FLASH, thinkingLevel: "low" as const };
	assert.equal(routeOf({ reason: "continuation", thinkingLevel: "high", previous, messages: [] }), "glm-5.3-flash:low");
	assert.equal(routeOf({ reason: "continuation", thinkingLevel: "low", previous: { model: MAIN, thinkingLevel: "high" }, messages: [] }), "glm-5.4:high");
	assert.equal(routeOf({ reason: "continuation", thinkingLevel: "high", previous: { model: MAIN }, messages: [] }), "glm-5.4:high", "a level pi did not record falls back to the lane");
});

test("degradeAfterEdit hands the rest of the turn to flash once main has edited", () => {
	const config = { ...router, degradeAfterEdit: true };
	const previous = { model: MAIN, thinkingLevel: "high" as const };
	assert.equal(routeOf({ reason: "continuation", thinkingLevel: "high", previous, messages: [user("a"), editResult()] }, config), "glm-5.3-flash:high");
	assert.equal(routeOf({ reason: "continuation", thinkingLevel: "high", previous, messages: [user("a")] }, config), "glm-5.4:high", "nothing edited yet");
	assert.equal(routeOf({ reason: "continuation", thinkingLevel: "high", previous: { model: FLASH, thinkingLevel: "low" }, messages: [user("a"), editResult()] }, config), "glm-5.3-flash:low", "already on flash");
	assert.equal(routeOf({ reason: "continuation", thinkingLevel: "high", previous, messages: [user("a"), editResult()] }), "glm-5.4:high", "off by default");
});

test("retry: the other model after a quota error, the same model otherwise", () => {
	const quota = { model: MAIN, thinkingLevel: "high" as const, message: failed(MAIN, "429 Too Many Requests") };
	assert.equal(routeOf({ reason: "retry", thinkingLevel: "high", failed: quota, messages: [] }), "glm-5.3-flash:high");
	const flashQuota = { model: FLASH, thinkingLevel: "low" as const, message: failed(FLASH, "Rate limit reached") };
	assert.equal(routeOf({ reason: "retry", thinkingLevel: "high", failed: flashQuota, messages: [] }), "glm-5.4:low", "main takes over at flash's level");
	const overload = { model: MAIN, thinkingLevel: "high" as const, message: failed(MAIN, "503 Service Unavailable") };
	assert.equal(routeOf({ reason: "retry", thinkingLevel: "low", failed: overload, messages: [] }), "glm-5.4:high");
	assert.equal(routeOf({ reason: "retry", thinkingLevel: "low", messages: [] }), "glm-5.3-flash:low", "routing itself failed: the lane");
});

test("direct requests — compaction and branch summaries — go to the summary model", () => {
	assert.equal(routeOf({ reason: "direct", thinkingLevel: "high", messages: [] }), "glm-5.3-flash:low");
	assert.equal(routeOf({ reason: "direct", thinkingLevel: "low", messages: [] }, { ...router, summaries: "main", summaryLevel: "high" }), "glm-5.4:high");
});

test("a model missing from the catalog is an error, not a silent fallback", () => {
	assert.throws(() => chooseRoute({ reason: "user", thinkingLevel: "high", messages: [] }, router, () => undefined), /zai\/glm-5\.4 is not in the catalog/);
});

test("glm.json: the router section merges field by field; invalid values fall back", () => {
	const merged = mergeConfig(DEFAULT_CONFIG, {
		router: { enabled: false, id: "auto", main: "opencode-go/glm-5.3", flash: "opencode-go/glm-5.3-flash", summaries: "main", summaryLevel: "high", degradeAfterEdit: true, contextWindow: 0 },
	});
	assert.deepEqual(merged.router, {
		enabled: false,
		id: "auto",
		main: "opencode-go/glm-5.3",
		flash: "opencode-go/glm-5.3-flash",
		summaries: "main",
		summaryLevel: "high",
		degradeAfterEdit: true,
		contextWindow: DEFAULT_CONFIG.router.contextWindow,
		maxTokens: DEFAULT_CONFIG.router.maxTokens,
	});
	assert.deepEqual(mergeConfig(DEFAULT_CONFIG, { router: { id: "a/b", main: "noprov", flash: "", summaries: "other", summaryLevel: "off", degradeAfterEdit: "yes" } }).router, DEFAULT_CONFIG.router);
	assert.deepEqual(mergeConfig(DEFAULT_CONFIG, { router: "nope" }).router, DEFAULT_CONFIG.router);
});

test("the virtual model is glm when it is the router's; other virtual models are not", () => {
	const virtual = { ...MAIN, id: DEFAULT_CONFIG.router.id, api: VIRTUAL_MODEL_API } as typeof MAIN;
	assert.equal(isVirtual(virtual), true);
	assert.equal(isVirtual(MAIN), false);
	assert.equal(isGlm(virtual, DEFAULT_CONFIG), true);
	assert.equal(isGlm({ ...virtual, id: "someone-elses-router" }, DEFAULT_CONFIG), false);
	assert.equal(isGlm(virtual, { ...DEFAULT_CONFIG, router: { ...DEFAULT_CONFIG.router, enabled: false } }), false);
});

test("routedModel resolves the physical model of the last request under a virtual selection", () => {
	const state = createState();
	const virtual = { ...MAIN, id: "glm-auto", api: VIRTUAL_MODEL_API } as typeof MAIN;
	const ctx = { modelRegistry: { find: (provider: string, id: string) => catalog({ provider, id }) } };
	assert.equal(routedModel(ctx as never, virtual, state), virtual, "no request yet: the selection itself");
	noteModel(state, virtual, "glm-5.3-flash");
	assert.equal(state.lastPhysical, "glm-5.3-flash");
	assert.deepEqual(state.lastModel, { provider: "zai", id: "glm-5.3-flash" });
	assert.equal(routedModel(ctx as never, virtual, state), FLASH);
	noteModel(state, MAIN, "glm-5.4");
	assert.equal(state.lastPhysical, undefined, "a physical selection records nothing extra");
	assert.equal(routedModel(ctx as never, MAIN, state), MAIN);
	noteModel(state, virtual, undefined);
	assert.equal(state.lastPhysical, undefined);
});

test("/glm apply under the router names both models, the lanes and the default", () => {
	const virtual = { ...MAIN, id: "glm-auto", api: VIRTUAL_MODEL_API, thinkingLevelMap: { off: null, low: "low", medium: null, high: "high", max: "max" } } as typeof MAIN;
	const settings = recommendedSettings(virtual, DEFAULT_CONFIG, catalog);
	assert.deepEqual(settings, {
		defaultProvider: "zai",
		defaultModel: "glm-auto",
		modelThinkingLevels: { "zai/glm-5.4": "high", "zai/glm-5.3-flash": "high", "zai/glm-auto": "high" },
		compaction: {
			modelOverrides: {
				"zai/glm-5.4": { reserveTokens: 131_072, keepRecentTokens: 65_536 },
				"zai/glm-5.3-flash": { reserveTokens: 131_072, keepRecentTokens: 65_536 },
				"zai/glm-auto": { reserveTokens: 131_072, keepRecentTokens: 65_536 },
			},
		},
		httpIdleTimeoutMs: 600_000,
		retry: { maxRetries: 10 },
		notices: { cacheMisses: true },
	});
	const missing = recommendedSettings(virtual, DEFAULT_CONFIG, () => undefined);
	assert.deepEqual((missing.compaction as { modelOverrides: object }).modelOverrides, { "zai/glm-auto": { reserveTokens: 131_072, keepRecentTokens: 65_536 } }, "models not in the catalog get no override; the selected virtual model does");
	assert.equal("defaultModel" in recommendedSettings(MAIN, DEFAULT_CONFIG, catalog), false);
});

const CUT = { text: "Part one is cut off", finishReason: "length" } as const;
const DONE = { text: "Part two finishes the thought" } as const;
const CATALOG = ["glm-5.4", "glm-5.3-flash"];

test("integration: under the router main answers, the turn stays on main, and glm's continue stays active", async () => {
	const server = await startMockZai([CUT, DONE]);
	const mock = await createMockSession({ server, extensionPaths: [GLM_EXTENSION], catalog: CATALOG, selectModel: "glm-auto", thinkingLevel: "high" });
	try {
		assert.equal(mock.session.model?.id, "glm-auto");
		await mock.run("write something long");
		assert.deepEqual(server.requests.map((r) => r.body.model), ["glm-5.4", "glm-5.4"], "user → main, continuation sticky");
		assert.deepEqual(server.requests[0].body.thinking, { type: "enabled", clear_thinking: false }, "main at high, as pi sends it for zai");
		assert.equal(lastMessageText(server.requests[1].body), CONTINUE_TEXT, "the hidden continue message: glm is active under the virtual model");
		assert.equal(mock.session.getLastAssistantText(), DONE.text);
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: the low lane runs on flash", async () => {
	const server = await startMockZai([{ text: "one", toolCalls: [{ name: "echo", arguments: { text: "x" } }] }, DONE]);
	const mock = await createMockSession({ server, extensionPaths: [GLM_EXTENSION], catalog: CATALOG, selectModel: "glm-auto", thinkingLevel: "low", tools: [echoTool()] });
	try {
		await mock.run("quick one");
		assert.deepEqual(server.requests.map((r) => r.body.model), ["glm-5.3-flash", "glm-5.3-flash"]);
		assert.deepEqual(server.requests[0].body.thinking, { type: "enabled", clear_thinking: false }, "flash at low");
		assert.equal(mock.session.getLastAssistantText(), DONE.text);
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: a quota error on main is retried on flash, which finishes the turn", async () => {
	const server = await startMockZai([{ error: { status: 429, code: "1302", message: "Rate limit reached for model glm-5.4" } }, DONE]);
	const mock = await createMockSession({
		server,
		extensionPaths: [GLM_EXTENSION],
		catalog: CATALOG,
		selectModel: "glm-auto",
		thinkingLevel: "high",
		settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 1 } },
	});
	try {
		await mock.run("hello");
		assert.deepEqual(server.requests.map((r) => r.body.model), ["glm-5.4", "glm-5.3-flash"]);
		assert.equal(mock.session.getLastAssistantText(), DONE.text);
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: compaction summaries go to flash and the answer comes from main", async () => {
	// A 1000-token threshold on a 1M window: the long first answer crosses it, the summary and the new prompt stay below.
	const LONG = { text: "lorem ipsum dolor sit amet ".repeat(300), finishReason: "stop" } as const;
	const server = await startMockZai([LONG, { text: "Summary: the user asked for lorem ipsum." }, DONE]);
	const mock = await createMockSession({
		server,
		extensionPaths: [GLM_EXTENSION],
		catalog: CATALOG,
		selectModel: "glm-auto",
		thinkingLevel: "high",
		settings: { compaction: { enabled: true, reserveTokens: 999_000, keepRecentTokens: 1 } },
	});
	try {
		await mock.run("write something long");
		await mock.run("and now compact");
		const isSummary = (r: (typeof server.requests)[number]) =>
			JSON.stringify((r.body.messages as Array<{ content: unknown }> | undefined)?.[0]?.content ?? "").includes("context summarization assistant");
		const summaries = server.requests.filter(isSummary).map((r) => r.body.model);
		const answers = server.requests.filter((r) => !isSummary(r)).map((r) => r.body.model);
		assert.ok(summaries.length >= 1, "a summary was requested");
		assert.deepEqual([...new Set(summaries)], ["glm-5.3-flash"], "every summary request is routed direct to flash");
		assert.deepEqual(answers, ["glm-5.4", "glm-5.4"], "the long answer and the new turn come from main");
		assert.notEqual(mock.session.getLastAssistantText(), LONG.text, "the second turn was answered, not replayed");
	} finally {
		mock.dispose();
		await server.close();
	}
});
