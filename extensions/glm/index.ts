/**
 * glm — GLM-first tuning for pi (Z.ai GLM-5.4 and later).
 *
 * One entry point registers every handler so the modules share state and run
 * in a fixed order. Everything is inert for models of other providers.
 */
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, type GlmConfig } from "./config.ts";
import { CONTINUE_CUSTOM_TYPE, CONTINUE_TEXT, outputRoom, shouldContinue } from "./continue.ts";
import { guardThinking } from "./guard.ts";
import { observeOutput } from "./output.ts";
import { createState, isGlm, noteModel, resetRunState, type GlmState } from "./state.ts";

/** Everything the modules need, passed to handlers instead of globals. */
export interface GlmRuntime {
	pi: ExtensionAPI;
	config: GlmConfig;
	state: GlmState;
}

export default function glm(pi: ExtensionAPI): void {
	const runtime: GlmRuntime = { pi, config: loadConfig({ agentDir: getAgentDir() }), state: createState() };
	const { state } = runtime;

	pi.on("before_provider_request", (event, ctx) => {
		const model = ctx.model;
		if (!isGlm(model, runtime.config)) return undefined;
		noteModel(state, model);
		state.lastOutput = observeOutput(pi, ctx, model, event.payload);
		const guard = guardThinking(event.payload, model, runtime.config.guard.enabled);
		if (!guard.changed) return undefined;
		state.lastGuard = { originalThinking: guard.originalThinking, at: Date.now() };
		return guard.payload;
	});

	pi.on("turn_end", (event, ctx) => {
		const model = ctx.model;
		if (!isGlm(model, runtime.config)) return undefined;
		const room = outputRoom(model, ctx.getContextUsage()?.tokens);
		const decision = shouldContinue(event.message, runtime.config.continue, state.continueCount, room);
		if (!decision.continue) return undefined;
		state.continueCount += 1;
		state.continueTotal += 1;
		return {
			entries: [{ type: "custom_message", customType: CONTINUE_CUSTOM_TYPE, content: CONTINUE_TEXT, display: false }],
			continue: true,
		};
	});

	pi.on("agent_start", () => resetRunState(state));

	pi.on("session_before_compact", () => { state.summarizing = true; });
	pi.on("session_before_tree", () => { state.summarizing = true; });
	pi.on("session_compact", () => { state.summarizing = false; });
	pi.on("session_compact_failed", () => { state.summarizing = false; });
	pi.on("session_tree", () => { state.summarizing = false; });
	pi.on("model_select", (event) => { noteModel(state, event.model); });
}
