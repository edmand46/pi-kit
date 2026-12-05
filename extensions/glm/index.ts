/**
 * glm — GLM-first tuning for pi (Z.ai GLM-5.4 and later).
 *
 * One entry point registers every handler so the modules share state and run
 * in a fixed order. Everything is inert for models of other providers.
 */
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, type GlmConfig } from "./config.ts";
import { guardThinking } from "./guard.ts";
import { observeOutput } from "./output.ts";
import { createState, isGlm, noteModel, type GlmState } from "./state.ts";

export default function glm(pi: ExtensionAPI): void {
	let config: GlmConfig = loadConfig({ agentDir: getAgentDir() });
	const state: GlmState = createState();

	pi.on("before_provider_request", (event, ctx) => {
		const model = ctx.model;
		if (!isGlm(model, config)) return undefined;
		noteModel(state, model);
		state.lastOutput = observeOutput(pi, ctx, model, event.payload);
		const guard = guardThinking(event.payload, model, config.guard.enabled);
		if (!guard.changed) return undefined;
		state.lastGuard = { originalThinking: guard.originalThinking, at: Date.now() };
		return guard.payload;
	});

	pi.on("session_before_compact", () => { state.summarizing = true; });
	pi.on("session_before_tree", () => { state.summarizing = true; });
	pi.on("session_compact", () => { state.summarizing = false; });
	pi.on("session_compact_failed", () => { state.summarizing = false; });
	pi.on("session_tree", () => { state.summarizing = false; });
	pi.on("model_select", (event) => { noteModel(state, event.model); });
}
