/**
 * /glm: status, apply and reload. Formatters are pure; the command itself is
 * exercised through the session's prompt dispatch.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { applyLines, recommendedSettings, recommendedThinkingLevel, statusLines } from "../../extensions/glm/command.ts";
import { DEFAULT_CONFIG, mergeConfig } from "../../extensions/glm/config.ts";
import { createState } from "../../extensions/glm/state.ts";
import { GLM_EXTENSION, createMockSession, echoTool, fakeGlmModel } from "../helpers/session.ts";
import { startMockZai } from "../helpers/mock-zai-server.ts";

const DISABLE_THINKING = fileURLToPath(new URL("../fixtures/disable-thinking-extension.ts", import.meta.url));
const model = fakeGlmModel({ baseUrl: "http://unused" });

test("recommended thinking level is the model's top level", () => {
	assert.equal(recommendedThinkingLevel(model), "max");
	assert.equal(recommendedThinkingLevel(fakeGlmModel({ baseUrl: "http://unused", thinkingLevelMap: { off: "none", low: "low", high: "high" } })), "high");
	assert.equal(recommendedThinkingLevel(fakeGlmModel({ baseUrl: "http://unused", thinkingLevelMap: { off: null, low: "low", high: "high" } })), "high");
	assert.equal(recommendedThinkingLevel(undefined), undefined);
	assert.equal(recommendedThinkingLevel({ ...model, thinkingLevelMap: undefined } as typeof model), undefined);
});

test("recommended settings name the model's override and the transport timeouts", () => {
	const settings = recommendedSettings(model) as { compaction: { modelOverrides: Record<string, { reserveTokens: number }> }; httpIdleTimeoutMs: number; retry: { maxRetries: number } };
	assert.deepEqual(settings.compaction.modelOverrides["zai/glm-5.4"], { reserveTokens: 131_072 });
	assert.equal(settings.httpIdleTimeoutMs, 600_000);
	assert.equal(settings.retry.maxRetries, 10);
});

test("apply output says what was set and what to paste", () => {
	const applied = applyLines(model, "high", "max");
	assert.equal(applied[0], "thinking level set to max (was high)");
	assert.match(applied[1], /settings\.json/);
	assert.match(applied[2], /"reserveTokens": 131072/);
	assert.equal(applyLines(model, "max", "max")[0], "thinking level set to max");
	assert.equal(applyLines(model, "high", undefined)[0], "thinking level left at high — model offers up to max");
	assert.equal(applyLines(undefined, "high", undefined)[0], "glm apply: no model selected");
});

test("status lines report model, context, pressure, counters, guard and activation", () => {
	const pi = { getSettings: () => ({ compaction: { reserveTokens: 120_000 } }) } as unknown as ExtensionAPI;
	const state = createState();
	state.continueTotal = 2;
	state.microcompactTotal = 1;
	state.microcompactTokensSaved = 9_100;
	state.lastOutput = { maxTokens: 903, estimatedUsage: 995_000, pressure: 1.1, at: 0 };
	const lines = statusLines({ pi, config: structuredClone(DEFAULT_CONFIG), state }, { model, getContextUsage: () => ({ tokens: 123_456, contextWindow: 1_000_000, percent: 12 }) }, DEFAULT_CONFIG, state, "/tmp/glm.json");
	assert.equal(lines[0], "glm · zai/glm-5.4");
	assert.equal(lines[1], "context 123k / 1.0M · compaction threshold 880k");
	assert.equal(lines[2], "pressure 14% · microcompact at 85% · last max_tokens 903");
	assert.match(lines[3], /^continue 0 this run \/ 2 total \(max 3 per run\) · microcompact 1 this session, 9k tokens saved · doom-loop reminders 0$/);
	assert.match(lines[4], /^guard on — no rewrites yet$/);
	assert.equal(lines[5], "active · zai, zai-coding-cn or hosts api.z.ai, open.bigmodel.cn · /tmp/glm.json");
	assert.equal(lines[6], "glm apply · glm reload");
	const off = { ...DEFAULT_CONFIG, providers: [], baseUrlHosts: [] };
	const quiet = statusLines({ pi, config: off, state }, { model, getContextUsage: () => undefined }, off, state, "x");
	assert.match(quiet[2], /^pressure \?/);
	assert.match(quiet[5], /^inactive for this model/);
});

test("mergeConfig re-reads a changed file and keeps the rest at defaults", () => {
	const reloaded = mergeConfig(DEFAULT_CONFIG, { guard: { enabled: false } });
	assert.equal(reloaded.guard.enabled, false);
	assert.deepEqual(reloaded.continue, DEFAULT_CONFIG.continue);
	assert.deepEqual(mergeConfig(DEFAULT_CONFIG, { providers: ["custom"], baseUrlHosts: [] }), { ...structuredClone(DEFAULT_CONFIG), providers: ["custom"], baseUrlHosts: [] });
	assert.deepEqual(mergeConfig(DEFAULT_CONFIG, "not json"), DEFAULT_CONFIG);
});

test("integration: /glm apply sets the top thinking level; /glm reload picks up a changed glm.json", async () => {
	const server = await startMockZai([{ text: "ok" }, { text: "ok" }]);
	const mock = await createMockSession({ server, extensionPaths: [DISABLE_THINKING, GLM_EXTENSION] });
	try {
		await mock.run("/glm apply");
		assert.equal(mock.session.thinkingLevel, "max");
		writeFileSync(join(mock.agentDir, "glm.json"), JSON.stringify({ guard: { enabled: false } }));
		await mock.run("hello");
		assert.deepEqual(server.requests[0].body.thinking, { type: "enabled", clear_thinking: false }, "still the old config: guard on");
		await mock.run("/glm reload");
		await mock.run("hello");
		assert.deepEqual(server.requests[1].body.thinking, { type: "disabled" }, "after reload: guard off, the neighbour's value passes");
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: unknown subcommand warns, /glm does not call the model", async () => {
	const server = await startMockZai([{ text: "unused" }]);
	const mock = await createMockSession({ server, tools: [echoTool()], extensionPaths: [GLM_EXTENSION] });
	try {
		await mock.run("/glm");
		await mock.run("/glm nonsense");
		assert.equal(server.requests.length, 0);
	} finally {
		mock.dispose();
		await server.close();
	}
});
