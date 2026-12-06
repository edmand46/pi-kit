/**
 * /glm: status, apply and reload. Formatters are pure; the command itself is
 * exercised through the session's prompt dispatch.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { applyLines, pendingSettings, recommendedSettings, statusLines, withDefaultTools } from "../../extensions/glm/command.ts";
import { DEFAULT_CONFIG, mergeConfig } from "../../extensions/glm/config.ts";
import { persistRecommended, readSettingsFile } from "../../extensions/glm/persist.ts";
import type { FindModel } from "../../extensions/glm/router.ts";
import { recommendedThinkingLevel } from "../../extensions/glm/settings.ts";
import { createState, VIRTUAL_MODEL_API } from "../../extensions/glm/state.ts";
import { GLM_EXTENSION, createMockSession, echoTool, fakeGlmModel } from "../helpers/session.ts";
import { startMockZai } from "../helpers/mock-zai-server.ts";

const DISABLE_THINKING = fileURLToPath(new URL("../fixtures/disable-thinking-extension.ts", import.meta.url));
const model = fakeGlmModel({ baseUrl: "http://unused" });
const virtual = { ...model, id: DEFAULT_CONFIG.router.id, api: VIRTUAL_MODEL_API, thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" } } as typeof model;
/** A `FindModel` that knows the given models. */
function registry(...models: Array<typeof model>): FindModel {
	return (ref) => models.find((m) => m.provider === ref.provider && m.id === ref.id);
}
/** The same models behind a session's `modelRegistry`, for `statusLines`. */
function modelRegistry(...models: Array<typeof model>) {
	const find = (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id);
	return { find } as unknown as ExtensionCommandContext["modelRegistry"];
}

test("recommended thinking level is the router's top lane, else the model's top level", () => {
	assert.equal(recommendedThinkingLevel(model), "high");
	assert.equal(recommendedThinkingLevel(fakeGlmModel({ baseUrl: "http://unused", thinkingLevelMap: { off: "none", low: "low", high: "high" } })), "high");
	assert.equal(recommendedThinkingLevel(fakeGlmModel({ baseUrl: "http://unused", thinkingLevelMap: { off: null, low: "low", high: "high" } })), "high");
	assert.equal(recommendedThinkingLevel(undefined), undefined);
	assert.equal(recommendedThinkingLevel({ ...model, thinkingLevelMap: undefined } as typeof model), undefined);
});

test("recommended settings name the model's override and the transport timeouts", () => {
	const settings = recommendedSettings(model, DEFAULT_CONFIG) as { compaction: { modelOverrides: Record<string, { reserveTokens: number; keepRecentTokens: number }> }; httpIdleTimeoutMs: number; retry: { maxRetries: number } };
	assert.deepEqual(settings.compaction.modelOverrides["zai/glm-5.4"], { reserveTokens: 131_072, keepRecentTokens: 65_536 });
	assert.equal(settings.httpIdleTimeoutMs, 600_000);
	assert.equal(settings.retry.maxRetries, 10);
	const small = recommendedSettings(fakeGlmModel({ baseUrl: "http://unused", contextWindow: 200_000 }), DEFAULT_CONFIG) as { compaction: { modelOverrides: Record<string, { keepRecentTokens: number }> } };
	assert.equal(small.compaction.modelOverrides["zai/glm-5.4"].keepRecentTokens, 25_000, "an eighth of a small window");
});

test("under the router the recommended settings name both models and the virtual selection", () => {
	const settings = recommendedSettings(virtual, DEFAULT_CONFIG, registry(model, { ...model, id: "glm-5.3-flash" })) as {
		defaultProvider: string;
		defaultModel: string;
		modelThinkingLevels: Record<string, string>;
		compaction: { modelOverrides: Record<string, { reserveTokens: number; keepRecentTokens: number }> };
		notices: { cacheMisses: boolean };
	};
	assert.equal(settings.defaultModel, "glm-auto");
	assert.equal(settings.defaultProvider, "zai");
	assert.deepEqual(settings.modelThinkingLevels, { "zai/glm-5.4": "high", "zai/glm-5.3-flash": "high", "zai/glm-auto": "high" });
	assert.deepEqual(Object.keys(settings.compaction.modelOverrides).sort(), ["zai/glm-5.3-flash", "zai/glm-5.4", "zai/glm-auto"]);
	assert.deepEqual(settings.compaction.modelOverrides["zai/glm-auto"], { reserveTokens: 131_072, keepRecentTokens: 65_536 });
	assert.deepEqual(settings.notices, { cacheMisses: true });
	const current = { ...settings, theme: "dark" };
	assert.deepEqual(pendingSettings(virtual, DEFAULT_CONFIG, current, registry(model)), [], "nothing pending once written; other keys ignored");
	assert.deepEqual(pendingSettings(virtual, DEFAULT_CONFIG, { theme: "dark" }, registry(model)), ["defaultProvider", "defaultModel", "modelThinkingLevels", "compaction", "httpIdleTimeoutMs", "retry", "notices"], "a missing section is one key");
	assert.deepEqual(pendingSettings(virtual, DEFAULT_CONFIG, { compaction: { modelOverrides: { "zai/glm-5.4": { reserveTokens: 1, keepRecentTokens: 2 } } } }, registry(model)), ["defaultProvider", "defaultModel", "modelThinkingLevels", "compaction.modelOverrides.zai/glm-5.4.reserveTokens", "compaction.modelOverrides.zai/glm-5.4.keepRecentTokens", "compaction.modelOverrides.zai/glm-auto", "httpIdleTimeoutMs", "retry", "notices"], "a wrong entry is named leaf by leaf");
	assert.deepEqual(pendingSettings(virtual, DEFAULT_CONFIG, { ...current, retry: { maxRetries: 3 } }, registry(model)), ["retry.maxRetries"]);
});

test("apply output says what was set and what was written", () => {
	const path = "/tmp/agent/settings.json";
	const written = applyLines("max", "high", virtual, { path, changed: ["httpIdleTimeoutMs", "retry.maxRetries"] });
	assert.equal(written[0], "thinking level set to max (was high)");
	assert.equal(written[1], `wrote httpIdleTimeoutMs, retry.maxRetries — ${path}; /reload applies it`);
	assert.equal(written[2], "Shift+Tab switches lanes");
	assert.equal(applyLines(undefined, "max", model, { path, changed: [] })[0], "thinking level left at max");
	assert.equal(applyLines(undefined, "max", model, { path, changed: [] })[1], `settings.json already has the recommended values — ${path}`);
	assert.equal(applyLines("max", "max", model, { path, changed: [] }).length, 2);
});

test("glm apply writes a deep merge into settings.json, other keys untouched, two-space layout", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-settings-"));
	writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ theme: "dark", retry: { maxRetries: 3, baseDelayMs: 9 }, compaction: { reserveTokens: 120_000 } }, null, 2)}\n`);
	const recommended = withDefaultTools(recommendedSettings(virtual, DEFAULT_CONFIG, registry(model, { ...model, id: "glm-5.3-flash" })), agentDir);
	const result = persistRecommended(agentDir, recommended);
	assert.equal(result.path, join(agentDir, "settings.json"));
	assert.ok(result.changed.includes("retry.maxRetries") && result.changed.includes("defaultModel") && result.changed.includes("defaultTools"), result.changed.join(", "));
	const written = readSettingsFile(agentDir) as { theme: string; retry: { maxRetries: number; baseDelayMs: number }; compaction: { reserveTokens: number; modelOverrides: Record<string, unknown> }; defaultTools: string[] };
	assert.equal(written.theme, "dark");
	assert.deepEqual(written.retry, { maxRetries: 10, baseDelayMs: 9 }, "object merged key by key");
	assert.equal(written.compaction.reserveTokens, 120_000, "the user's own reserve stays");
	assert.ok(written.compaction.modelOverrides["zai/glm-5.4"]);
	assert.deepEqual(written.defaultTools, ["+grep", "+find", "+ls", "+codemode"]);
	assert.ok(readFileSync(join(agentDir, "settings.json"), "utf8").endsWith("}\n"), "pi's layout: two spaces and a trailing newline");
	assert.deepEqual(persistRecommended(agentDir, recommended).changed, [], "idempotent");
	writeFileSync(join(agentDir, "settings.json"), "{ not json");
	assert.throws(() => persistRecommended(agentDir, recommended), /not an object|JSON/);
});

test("status lines report model, context, the modules, guard and activation; under the router the lanes", () => {
	const pi = { getSettings: () => ({ compaction: { reserveTokens: 120_000 } }) } as unknown as ExtensionAPI;
	const state = createState();
	state.continueTotal = 2;
	state.microcompactTotal = 1;
	state.microcompactTokensSaved = 9_100;
	state.lastOutput = { maxTokens: 903, estimatedUsage: 995_000, pressure: 1.1, at: 0 };
	const ctx = { model, getContextUsage: () => ({ tokens: 123_456, contextWindow: 1_000_000, percent: 12 }), modelRegistry: modelRegistry() };
	const lines = statusLines({ pi, config: structuredClone(DEFAULT_CONFIG), state }, ctx, "/tmp/glm.json");
	assert.equal(lines[0], "glm · zai/glm-5.4");
	assert.equal(lines[1], "context 123k / 1.0M · compaction threshold 880k");
	assert.equal(lines[2], "pressure 14% · microcompact at 85% · last max_tokens 903");
	assert.equal(lines[3], "continue 0 this run / 2 total (max 3 per run)");
	assert.equal(lines[4], "microcompact 1 this session, 9k tokens saved");
	assert.equal(lines[5], "doom-loop reminders 0");
	assert.equal(lines[6], "guard on — no rewrites yet");
	assert.equal(lines[7], "active · zai, zai-coding-cn or hosts api.z.ai, open.bigmodel.cn · /tmp/glm.json");
	assert.equal(lines[8], "glm apply — settings.json lacks compaction.modelOverrides, httpIdleTimeoutMs, retry · glm reload");
	const applied = statusLines({ pi: { getSettings: () => ({ ...recommendedSettings(model, DEFAULT_CONFIG) }) } as unknown as ExtensionAPI, config: structuredClone(DEFAULT_CONFIG), state }, ctx, "x");
	assert.equal(applied[8], "glm apply · glm reload", "nothing pending once applied");
	state.settingsWritten = ["retry.maxRetries"];
	assert.equal(statusLines({ pi, config: structuredClone(DEFAULT_CONFIG), state }, ctx, "x")[8], "settings.json written at start (1 key) — /reload applies it · glm reload", "written this session, not yet reloaded");
	state.settingsWritten = undefined;
	const routed = statusLines({ pi, config: structuredClone(DEFAULT_CONFIG), state }, { ...ctx, model: virtual, modelRegistry: modelRegistry(model) }, "x");
	assert.equal(routed[0], "glm · zai/glm-auto");
	assert.equal(routed[2], "router glm-auto · low → glm-5.3-flash · high → glm-5.4 · summaries flash:low · last request none yet");
	assert.equal(routed.length, 10, "one router line after the context line");
	assert.equal(routed[3], lines[2], "the pressure line follows");
	state.lastPhysical = "glm-5.4";
	const afterRequest = statusLines({ pi, config: structuredClone(DEFAULT_CONFIG), state }, { ...ctx, model: virtual, modelRegistry: modelRegistry(model) }, "x");
	assert.match(afterRequest[2], /last request glm-5\.4$/);
	assert.equal(afterRequest[1], "context 123k / 1.0M · compaction threshold 880k", "the routed model's window and override");
	const off = { ...DEFAULT_CONFIG, providers: [], baseUrlHosts: [] };
	const quiet = statusLines({ pi, config: off, state }, { ...ctx, getContextUsage: () => undefined }, "x");
	assert.match(quiet[2], /^pressure \?/);
	assert.match(quiet[7], /^inactive for this model/);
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
		assert.equal(mock.session.thinkingLevel, "high");
		const written = readSettingsFile(mock.agentDir) as { defaultModel?: string; retry: { maxRetries: number } };
		assert.equal(written.retry.maxRetries, 10, "apply wrote the file in the agent directory");
		assert.equal(written.defaultModel, undefined, "a physical model was selected: no default written for it");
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
