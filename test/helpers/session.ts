/**
 * An isolated pi agent session that talks to the mock Z.ai server through a
 * fake `zai/glm-5.4` model, with none of the user's ~/.pi/agent resources.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type InlineExtension,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai/compat";
import type { MockZaiServer } from "./mock-zai-server.ts";

export const GLM_PROVIDER = "zai";
export const GLM_MODEL_ID = "glm-5.4";
export const MOCK_API_KEY = "mock-key";
/** The shipped glm extension entry, for tests that exercise it end to end. */
export const GLM_EXTENSION = fileURLToPath(new URL("../../extensions/glm/index.ts", import.meta.url));

export const GLM_THINKING_LEVEL_MAP = {
	off: null,
	minimal: null,
	low: "low",
	medium: null,
	high: "high",
	xhigh: null,
	max: "max",
} as const;

/** Same compat flags pi's generated catalog sets for zai GLM-5.x models. */
export const GLM_COMPAT = {
	supportsStore: false,
	supportsReasoningEffort: true,
	maxTokensField: "max_tokens",
	thinkingFormat: "zai",
	supportsStrictMode: true,
	zaiToolStream: true,
} as const;

export interface FakeGlmModelOptions {
	baseUrl: string;
	provider?: string;
	id?: string;
	api?: string;
	contextWindow?: number;
	maxTokens?: number;
	/** Thinking levels the fake model offers; see `thinkingLevelMap`. */
	thinkingLevelMap?: Record<string, string | null>;
	reasoning?: boolean;
}

export function fakeGlmModel(options: FakeGlmModelOptions): Model<any> {
	return {
		provider: options.provider ?? GLM_PROVIDER,
		id: options.id ?? GLM_MODEL_ID,
		name: "GLM-5.4 (mock)",
		api: options.api ?? "openai-completions",
		baseUrl: options.baseUrl,
		reasoning: options.reasoning ?? true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: options.contextWindow ?? 1_000_000,
		maxTokens: options.maxTokens ?? 131_072,
		thinkingLevelMap: options.thinkingLevelMap ?? { ...GLM_THINKING_LEVEL_MAP },
		compat: { ...GLM_COMPAT },
	} as unknown as Model<any>;
}

export interface MockSessionOptions {
	server: MockZaiServer;
	extensionPaths?: string[];
	extensionFactories?: InlineExtension[];
	settings?: Record<string, unknown>;
	tools?: ToolDefinition[];
	model?: Partial<FakeGlmModelOptions>;
	thinkingLevel?: "off" | "low" | "high" | "max";
	/** Omit to start without a thinking level (pi sends `thinking: {type: "disabled"}`). */
	systemPrompt?: string;
	/** Written as glm.json into the isolated agent directory. */
	glmConfig?: Record<string, unknown>;
}

export interface MockSession {
	session: AgentSession;
	cwd: string;
	agentDir: string;
	/** Prompt and wait for pi to settle (no automatic continuation pending). */
	run(prompt: string): Promise<void>;
	dispose(): void;
}

export async function createMockSession(options: MockSessionOptions): Promise<MockSession> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-kit-cwd-"));
	const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-agent-"));
	// Extensions read their config through getAgentDir() (PI_CODING_AGENT_DIR); keep them off the real ~/.pi/agent.
	process.env.PI_CODING_AGENT_DIR = agentDir;
	if (options.glmConfig) writeFileSync(join(agentDir, "glm.json"), JSON.stringify(options.glmConfig));
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	const model = fakeGlmModel({ baseUrl: `${options.server.url}/api/coding/paas/v4`, ...(options.model ?? {}) });
	await modelRuntime.setRuntimeApiKey(model.provider, MOCK_API_KEY);

	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		additionalExtensionPaths: options.extensionPaths ?? [],
		extensionFactories: options.extensionFactories ?? [],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPromptOverride: () => options.systemPrompt ?? "You are a test assistant. Use tools when the task needs them.",
	});
	await resourceLoader.reload();

	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: true, reserveTokens: 120_000, keepRecentTokens: 20_000 },
		retry: { enabled: false },
		...(options.settings ?? {}),
	});

	const { session } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime,
		model,
		// Omitted on purpose when undefined: the request then carries no reasoning level at all.
		...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
		resourceLoader,
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager,
		noTools: "all",
		customTools: options.tools ?? [],
		// `noTools` empties the default set, so name the custom tools to make them active.
		tools: (options.tools ?? []).map((tool) => tool.name),
	});

	return {
		session,
		cwd,
		agentDir,
		async run(prompt) {
			await session.prompt(prompt);
			await session.waitForIdle();
		},
		dispose() {
			session.dispose();
		},
	};
}

/** A tool that returns its input as text; the only tool in most tests. */
export function echoTool(): ToolDefinition {
	return {
		name: "echo",
		label: "Echo",
		description: "Return the given text unchanged.",
		parameters: {
			type: "object",
			properties: { text: { type: "string" } },
			required: ["text"],
		} as unknown as ToolDefinition["parameters"],
		execute: async (_id: string, params: unknown) => ({
			content: [{ type: "text" as const, text: String((params as { text: unknown }).text) }],
			details: {},
		}),
	} as unknown as ToolDefinition;
}
