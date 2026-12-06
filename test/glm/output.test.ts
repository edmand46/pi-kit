/**
 * Output window: glm only observes pi's own clamp of `max_tokens`; the wire
 * value must be identical with and without the extension.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { requestedMaxTokens } from "../../extensions/glm/output.ts";
import { compactionSettingsFor, contextPressure, recommendedCompactionOverride } from "../../extensions/glm/settings.ts";
import { DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GLM_EXTENSION, createMockSession, echoTool, fakeGlmModel } from "../helpers/session.ts";
import { startMockZai } from "../helpers/mock-zai-server.ts";

const NEAR_FULL_WINDOW = { toolCalls: [{ name: "echo", arguments: { text: "x" } }], usage: { promptTokens: 990_000, completionTokens: 5_000 } };

test("requestedMaxTokens reads either field name and nothing else", () => {
	assert.equal(requestedMaxTokens({ max_tokens: 10 }), 10);
	assert.equal(requestedMaxTokens({ max_completion_tokens: 20 }), 20);
	assert.equal(requestedMaxTokens({ max_tokens: "10" }), undefined);
	assert.equal(requestedMaxTokens({}), undefined);
	assert.equal(requestedMaxTokens(null), undefined);
});

test("compaction settings resolve model override, then ordinary value, then pi default", () => {
	const model = fakeGlmModel({ baseUrl: "http://unused" });
	const pi = (compaction: unknown) => ({ getSettings: () => ({ compaction }) }) as unknown as ExtensionAPI;
	assert.deepEqual(compactionSettingsFor(pi(undefined), model), DEFAULT_COMPACTION_SETTINGS);
	assert.deepEqual(compactionSettingsFor(pi({ reserveTokens: 1000 }), model), { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 1000 });
	assert.deepEqual(compactionSettingsFor(pi({ reserveTokens: 1000, modelOverrides: { "zai/glm-5.4": { reserveTokens: 7000 } } }), model), { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 7000 });
	assert.deepEqual(compactionSettingsFor(pi({ reserveTokens: -5 }), model), { enabled: true, reserveTokens: DEFAULT_COMPACTION_SETTINGS.reserveTokens, keepRecentTokens: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens }, "invalid values fall back");
	assert.deepEqual(recommendedCompactionOverride(model), { reserveTokens: 131_072, keepRecentTokens: 65_536 }, "room for a full answer, 64k kept verbatim");
	assert.equal(recommendedCompactionOverride({ ...model, contextWindow: 0 }).keepRecentTokens, DEFAULT_COMPACTION_SETTINGS.keepRecentTokens, "unknown window: pi's default");
});

test("contextPressure is usage over pi's compaction threshold", () => {
	const model = fakeGlmModel({ baseUrl: "http://unused" });
	const pi = (reserveTokens?: number) => ({ getSettings: () => ({ compaction: reserveTokens === undefined ? {} : { reserveTokens } }) }) as unknown as ExtensionAPI;
	assert.equal(contextPressure(pi(), model, undefined), undefined);
	assert.equal(contextPressure(pi(), model, null), undefined);
	assert.equal(contextPressure(pi(), undefined, 1000), undefined);
	const threshold = 1_000_000 - DEFAULT_COMPACTION_SETTINGS.reserveTokens;
	assert.equal(contextPressure(pi(), model, threshold), 1);
	assert.equal(contextPressure(pi(), model, threshold / 2), 0.5);
	assert.equal(contextPressure(pi(), model, 900_000), 900_000 / threshold);
	assert.equal(contextPressure(pi(500_000), model, 250_000), 0.5);
});

test("integration: glm leaves pi's clamp of max_tokens exactly as pi computed it", async () => {
	const seen: unknown[] = [];
	for (const extensionPaths of [[], [GLM_EXTENSION]]) {
		const server = await startMockZai([NEAR_FULL_WINDOW, { text: "done" }]);
		const mock = await createMockSession({ server, tools: [echoTool()], extensionPaths, settings: { compaction: { enabled: false } } });
		try {
			await mock.run("echo");
			seen.push(server.requests[0].body.max_tokens, server.requests[1].body.max_tokens);
		} finally {
			mock.dispose();
			await server.close();
		}
	}
	assert.deepEqual(seen.slice(0, 2), seen.slice(2, 4), "same wire values with and without glm");
	assert.equal(seen[0], 131_072);	// pi: min(32768, window − input − 4096) once the 15% margin no longer leaves 32768 for the answer.
	assert.equal(seen[1], 1_000_000 - 995_001 - 4_096);
});
