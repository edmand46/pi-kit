/**
 * Per-session in-memory state shared by all glm handlers. Nothing here is
 * persisted; a new session or a reload starts clean.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import type { GlmConfig } from "./config.ts";

/** pi's catalog api id for virtual models (`VIRTUAL_MODEL_API` in pi's core, not exported from the package root). */
export const VIRTUAL_MODEL_API = "pi-virtual";

/** Everything the modules need, passed to handlers instead of globals. */
export interface GlmRuntime {
	pi: ExtensionAPI;
	config: GlmConfig;
	state: GlmState;
}

/** What the last request asked for, after pi's own clamp of `max_tokens` to the context window. */
export interface OutputWindowRecord {
	/** `max_tokens` pi sent. */
	maxTokens: number | undefined;
	/** Estimated context tokens when the request was made, from pi's context usage. */
	estimatedUsage: number | undefined;
	/** Fraction of the context window pi's compaction threshold allows. */
	pressure: number | undefined;
	at: number;
}

export interface GuardRecord {
	originalThinking: unknown;
	at: number;
}

export interface MicrocompactRecord {
	at: number;
	pressure: number;
	clearedResults: number;
	tokensSaved: number;
}

export interface GlmState {
	/** Output-limit continue messages sent in the current run. */
	continueCount: number;
	continueTotal: number;
	microcompactTotal: number;
	microcompactTokensSaved: number;
	lastMicrocompact: MicrocompactRecord | undefined;
	/** Current consecutive identical tool-call streak. */
	streakKey: string | undefined;
	streakCount: number;
	streakToolName: string | undefined;
	remindersThisTurn: number;
	remindersTotal: number;
	/** True between `session_before_compact` and the summary's completion. */
	summarizing: boolean;
	lastOutput: OutputWindowRecord | undefined;
	lastGuard: GuardRecord | undefined;
	/** Provider/model of the last request glm saw, for the `/glm` status. */
	lastModel: { provider: string; id: string } | undefined;
	/** Under a virtual selection, the id of the physical model pi routed the last request to. */
	lastPhysical: string | undefined;
	/** The model the kit selected at this session's start, when it did. */
	startupModel: Model<any> | undefined;
	/** Keys the kit wrote into settings.json at this session's start; the effective settings lag until `/reload`. */
	settingsWritten: string[] | undefined;
}

export function createState(): GlmState {
	return {
		continueCount: 0,
		continueTotal: 0,
		microcompactTotal: 0,
		microcompactTokensSaved: 0,
		lastMicrocompact: undefined,
		streakKey: undefined,
		streakCount: 0,
		streakToolName: undefined,
		remindersThisTurn: 0,
		remindersTotal: 0,
		summarizing: false,
		lastOutput: undefined,
		lastGuard: undefined,
		lastModel: undefined,
		lastPhysical: undefined,
		startupModel: undefined,
		settingsWritten: undefined,
	};
}

/** Reset everything scoped to one run (a user prompt and its follow-up requests). */
export function resetRunState(state: GlmState): void {
	state.continueCount = 0;
	state.streakKey = undefined;
	state.streakCount = 0;
	state.streakToolName = undefined;
	state.remindersThisTurn = 0;
}

/** Record the model of a request; `physical` is the routed model under a virtual selection. */
export function noteModel(state: GlmState, model: Model<any> | undefined, physical?: string): void {
	state.lastModel = model ? { provider: model.provider, id: physical ?? model.id } : undefined;
	state.lastPhysical = physical !== undefined && physical !== model?.id ? physical : undefined;
}

export function isVirtual(model: Model<any> | undefined): boolean {
	return model?.api === VIRTUAL_MODEL_API;
}

/**
 * The model the next request will go to. Under a virtual selection that is the
 * physical model of the last request (the router keeps a turn on it), whose
 * window and compaction override apply; anything else is the selection itself.
 */
export function routedModel(ctx: Pick<ExtensionContext, "modelRegistry">, model: Model<any>, state: GlmState): Model<any> {
	if (!isVirtual(model) || !state.lastPhysical) return model;
	return ctx.modelRegistry.find(model.provider, state.lastPhysical) ?? model;
}

/** glm is active for the configured provider ids, or for OpenAI-compatible models on the configured hosts. */
export function isGlm(model: Model<any> | undefined, config: GlmConfig): model is Model<any> {
	if (!model) return false;
	if (isVirtual(model)) return config.router.enabled && model.id === config.router.id;
	if (config.providers.includes(model.provider)) return true;
	if (model.api !== "openai-completions" || !model.baseUrl) return false;
	const host = hostnameOf(model.baseUrl);
	return host !== undefined && config.baseUrlHosts.includes(host);
}

function hostnameOf(url: string): string | undefined {
	try {
		return new URL(url).hostname;
	} catch {
		return undefined;
	}
}

/** GLM-5.4 and later reject `thinking: { type: "disabled" }`; pi hides "off" for them with a null map entry. */
export function thinkingCannotBeDisabled(model: Model<any>): boolean {
	return model.thinkingLevelMap?.off === null;
}
