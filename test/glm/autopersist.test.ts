/**
 * Auto-persist: the kit writes the recommended settings once, at a TUI start,
 * into a settings.json that has none of them yet — and leaves a hand-kept file
 * to `/glm apply`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistAtStart, shouldPersist, type PersistInput } from "../../extensions/glm/autopersist.ts";
import { DEFAULT_CONFIG, type GlmConfig } from "../../extensions/glm/config.ts";
import { createState, isVirtual, VIRTUAL_MODEL_API, type GlmRuntime } from "../../extensions/glm/state.ts";
import { echoTool, fakeGlmModel } from "../helpers/session.ts";
import { GLM_EXTENSION, createMockSession } from "../helpers/session.ts";
import { startMockZai } from "../helpers/mock-zai-server.ts";

const model = fakeGlmModel({ baseUrl: "http://unused" });
const virtual = { ...model, id: "glm-auto", api: VIRTUAL_MODEL_API, thinkingLevelMap: { off: null, low: "low", high: "high" } } as typeof model;
const flash = { ...model, id: "glm-5.3-flash" } as typeof model;
const registry = { find: (provider: string, id: string) => [model, virtual, flash].find((m) => m.provider === provider && m.id === id) };
const RECOMMENDED = { defaultModel: "glm-auto", retry: { maxRetries: 10 }, compaction: { modelOverrides: {} } };

function input(overrides: Partial<PersistInput> = {}): PersistInput {
	return { reason: "startup", hasUI: true, persist: true, model: virtual, config: DEFAULT_CONFIG, current: undefined, recommended: RECOMMENDED, ...overrides };
}

test("the kit writes at a TUI start, for a GLM model, into a file without any of its keys yet", () => {
	assert.equal(shouldPersist(input()).ok, true, "no file yet");
	assert.equal(shouldPersist(input({ current: { theme: "dark", deviceId: "abc" } })).ok, true, "pi's own bookkeeping is not a hand-kept file");
	assert.equal(shouldPersist(input({ current: { defaultTools: ["+grep"] } })).ok, true, "defaultTools is the kit's own runtime change");
	assert.deepEqual(shouldPersist(input({ reason: "reload" })), { ok: false, why: "not a startup" });
	assert.deepEqual(shouldPersist(input({ reason: "new" })), { ok: false, why: "not a startup" });
	assert.deepEqual(shouldPersist(input({ hasUI: false })), { ok: false, why: "no UI to report the write" });
	assert.deepEqual(shouldPersist(input({ persist: false })), { ok: false, why: "setup.persist is off" });
	assert.deepEqual(shouldPersist(input({ model: { ...model, provider: "anthropic" } })), { ok: false, why: "not a GLM model" });
	assert.deepEqual(shouldPersist(input({ model: undefined })), { ok: false, why: "not a GLM model" });
	assert.deepEqual(shouldPersist(input({ current: { ...RECOMMENDED } })), { ok: false, why: "already has the recommended values" });
	assert.deepEqual(shouldPersist(input({ current: { retry: { maxRetries: 3 } } })), { ok: false, why: "the file is kept by hand" });
});

function runtimeWith(config: GlmConfig, startupModel = virtual): GlmRuntime {
	const state = createState();
	state.startupModel = startupModel as never;
	return { config, state } as unknown as GlmRuntime;
}

test("a fresh settings.json gets the recommended keys once; the second start finds nothing to do", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-autopersist-"));
	writeFileSync(join(agentDir, "settings.json"), '{\n  "theme": "dark"\n}\n');
	const outcome = persistAtStart({ hasUI: true, modelRegistry: registry }, runtimeWith(DEFAULT_CONFIG), "startup", agentDir);
	assert.deepEqual(outcome, { note: "settings.json: wrote defaultProvider, defaultModel, modelThinkingLevels, compaction, httpIdleTimeoutMs, retry, notices, defaultTools — /reload applies it", level: "info" });
	const written = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>;
	assert.equal(written.theme, "dark", "other keys untouched");
	assert.equal(written.defaultModel, "glm-auto");
	assert.deepEqual(written.modelThinkingLevels, { "zai/glm-5.4": "high", "zai/glm-5.3-flash": "high", "zai/glm-auto": "high" });
	assert.ok((written.compaction as { modelOverrides: Record<string, unknown> }).modelOverrides["zai/glm-auto"]);
	assert.equal((written.retry as { maxRetries: number }).maxRetries, 10);
	assert.deepEqual(written.defaultTools, ["+grep", "+find", "+ls", "+codemode"]);
	assert.equal(persistAtStart({ hasUI: true, modelRegistry: registry }, runtimeWith(DEFAULT_CONFIG), "startup", agentDir), undefined, "nothing pending any more");
});

test("a hand-kept file, a headless run, an opt-out and a later reason are left alone; an unparsable file gets a warning", () => {
	const kept = mkdtempSync(join(tmpdir(), "pi-kit-autopersist-"));
	writeFileSync(join(kept, "settings.json"), '{\n  "retry": { "maxRetries": 3 }\n}\n');
	assert.equal(persistAtStart({ hasUI: true, modelRegistry: registry }, runtimeWith(DEFAULT_CONFIG), "startup", kept), undefined);
	assert.equal(readFileSync(join(kept, "settings.json"), "utf8"), '{\n  "retry": { "maxRetries": 3 }\n}\n');

	const headless = mkdtempSync(join(tmpdir(), "pi-kit-autopersist-"));
	assert.equal(persistAtStart({ hasUI: false, modelRegistry: registry }, runtimeWith(DEFAULT_CONFIG), "startup", headless), undefined);
	assert.equal(persistAtStart({ modelRegistry: registry }, runtimeWith(DEFAULT_CONFIG), "startup", headless), undefined, "hasUI unknown: no write");
	assert.equal(persistAtStart({ hasUI: true, modelRegistry: registry }, runtimeWith(DEFAULT_CONFIG), "reload", headless), undefined);

	const optOut = mkdtempSync(join(tmpdir(), "pi-kit-autopersist-"));
	const off = { ...DEFAULT_CONFIG, setup: { ...DEFAULT_CONFIG.setup, persist: false } };
	assert.equal(persistAtStart({ hasUI: true, modelRegistry: registry }, runtimeWith(off), "startup", optOut), undefined);

	const broken = mkdtempSync(join(tmpdir(), "pi-kit-autopersist-"));
	writeFileSync(join(broken, "settings.json"), "{ not json");
	const outcome = persistAtStart({ hasUI: true, modelRegistry: registry }, runtimeWith(DEFAULT_CONFIG), "startup", broken);
	assert.equal(outcome?.level, "warning");
	assert.match(outcome?.note ?? "", /settings.json left untouched/);
	assert.equal(readFileSync(join(broken, "settings.json"), "utf8"), "{ not json");
});

test("integration: a TUI start in a fresh agent directory writes settings.json once, with the router as the default", async () => {
	const server = await startMockZai([{ text: "ok" }]);
	const mock = await createMockSession({ server, catalog: ["glm-5.4", "glm-5.3-flash"], tools: [echoTool()], extensionPaths: [GLM_EXTENSION] });
	try {
		// hasUI is true only with a UI context: the mock gets a bare one that collects the launch line.
		const notices: string[] = [];
		const uiContext = { notify: (text: string) => notices.push(text) } as never;
		await mock.session.bindExtensions({ mode: "tui", uiContext });
		const written = JSON.parse(readFileSync(join(mock.agentDir, "settings.json"), "utf8")) as Record<string, unknown>;
		assert.equal(written.defaultModel, "glm-auto");
		assert.equal(written.defaultProvider, "zai");
		assert.deepEqual((written.modelThinkingLevels as Record<string, string>)["zai/glm-auto"], "high");
		assert.equal(notices.length, 1, "one line at launch");
		assert.match(notices[0], /^glm: settings.json: wrote .*\/reload applies it$/);
		await mock.session.bindExtensions({ mode: "tui", uiContext });
		assert.deepEqual(JSON.parse(readFileSync(join(mock.agentDir, "settings.json"), "utf8")), written, "a second start changes nothing");
		assert.equal(notices.length, 1, "and nothing to say the second time");
	} finally {
		mock.dispose();
		await server.close();
	}
});
