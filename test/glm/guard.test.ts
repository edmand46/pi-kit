/**
 * Guard: GLM-5.4 rejects `thinking: { type: "disabled" }`. The guard rewrites it
 * only for active models whose level map hides "off", and never otherwise.
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { DEFAULT_CONFIG } from "../../extensions/glm/config.ts";
import { guardThinking } from "../../extensions/glm/guard.ts";
import { isGlm } from "../../extensions/glm/state.ts";
import type { Model } from "@earendil-works/pi-ai";
import { GLM_EXTENSION, createMockSession, echoTool, fakeGlmModel } from "../helpers/session.ts";
import { startMockZai } from "../helpers/mock-zai-server.ts";

const DISABLE_THINKING = fileURLToPath(new URL("../fixtures/disable-thinking-extension.ts", import.meta.url));
const forcedThinkingModel = fakeGlmModel({ baseUrl: "http://unused" });
const optionalThinkingModel = fakeGlmModel({ baseUrl: "http://unused", thinkingLevelMap: { off: "none", low: "low", high: "high", max: "max" } });

test("rewrites disabled to enabled with preserved thinking for a forced-thinking model", () => {
	const result = guardThinking({ model: "glm-5.4", thinking: { type: "disabled" }, max_tokens: 10 }, forcedThinkingModel, true);
	assert.equal(result.changed, true);
	assert.deepEqual((result.payload as { thinking: unknown }).thinking, { type: "enabled", clear_thinking: false });
	assert.equal((result.payload as { max_tokens: number }).max_tokens, 10, "other fields untouched");
	assert.deepEqual(result.originalThinking, { type: "disabled" });
});

test("leaves a model that may disable thinking alone", () => {
	const result = guardThinking({ thinking: { type: "disabled" } }, optionalThinkingModel, true);
	assert.equal(result.changed, false);
	assert.equal(result.payload, undefined);
});

test("leaves enabled, missing and malformed thinking alone", () => {
	for (const payload of [{ thinking: { type: "enabled" } }, { thinking: { type: "enabled", clear_thinking: false } }, {}, { thinking: "disabled" }, { thinking: null }, null, "string"]) {
		const result = guardThinking(payload, forcedThinkingModel, true);
		assert.equal(result.changed, false, JSON.stringify(payload));
		assert.equal(result.payload, undefined);
	}
});

test("does nothing when disabled by config or without a model", () => {
	assert.equal(guardThinking({ thinking: { type: "disabled" } }, forcedThinkingModel, false).changed, false);
	assert.equal(guardThinking({ thinking: { type: "disabled" } }, undefined, true).changed, false);
});

test("integration: pi's own payload for glm-5.4 passes through with thinking enabled and preserved", async () => {
	const server = await startMockZai([{ text: "ok" }]);
	const mock = await createMockSession({ server, tools: [echoTool()], extensionPaths: [GLM_EXTENSION], thinkingLevel: "max" });
	try {
		await mock.run("hello");
		const body = server.requests[0].body;
		assert.deepEqual(body.thinking, { type: "enabled", clear_thinking: false });
		assert.equal(body.reasoning_effort, "max");
		assert.equal(body.tool_stream, true);
		assert.equal(body.max_tokens, 131_072, "small context: pi's clamp leaves the model's limit alone");
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: a neighbouring extension forcing disabled thinking is corrected on the wire", async () => {
	const server = await startMockZai([{ text: "ok" }]);
	const mock = await createMockSession({ server, tools: [echoTool()], extensionPaths: [DISABLE_THINKING, GLM_EXTENSION] });
	try {
		await mock.run("hello");
		assert.deepEqual(server.requests[0].body.thinking, { type: "enabled", clear_thinking: false });
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("isGlm: provider id, or OpenAI-compatible model on a configured host", () => {
	const config = { ...DEFAULT_CONFIG, providers: ["zai"] };
	const zai = fakeGlmModel({ baseUrl: "http://unused" });
	assert.equal(isGlm(zai, config), true);
	assert.equal(isGlm(fakeGlmModel({ baseUrl: "http://unused", provider: "custom" }), config), false, "unknown host");
	const onZaiHost = fakeGlmModel({ baseUrl: "https://api.z.ai/api/coding/paas/v4", provider: "custom" });
	assert.equal(isGlm(onZaiHost, config), true);
	assert.equal(isGlm({ ...onZaiHost, api: "anthropic-messages" } as unknown as Model<any>, config), false, "other transport on a Z.ai host stays inert");
	assert.equal(isGlm({ ...onZaiHost, baseUrl: "https://open.bigmodel.cn/api/paas/v4" } as unknown as Model<any>, config), true);
	assert.equal(isGlm(undefined, config), false);
	assert.equal(isGlm(zai, { ...config, providers: [], baseUrlHosts: [] }), false, "switched off by config");
});

test("integration: inert when the model is not active by config; the neighbour's disabled thinking reaches the wire untouched", async () => {
	const server = await startMockZai([{ text: "ok" }]);
	const mock = await createMockSession({ server, extensionPaths: [DISABLE_THINKING, GLM_EXTENSION], glmConfig: { providers: [], baseUrlHosts: [] } });
	try {
		await mock.run("hello");
		assert.equal(server.requests.length, 1);
		assert.deepEqual(server.requests[0].body.thinking, { type: "disabled" });
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: guard can be switched off in glm.json", async () => {
	const server = await startMockZai([{ text: "ok" }]);
	const mock = await createMockSession({ server, extensionPaths: [DISABLE_THINKING, GLM_EXTENSION], glmConfig: { guard: { enabled: false } } });
	try {
		await mock.run("hello");
		assert.deepEqual(server.requests[0].body.thinking, { type: "disabled" });
	} finally {
		mock.dispose();
		await server.close();
	}
});
