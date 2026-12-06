/**
 * glm — GLM-first tuning for pi (Z.ai GLM-5.4 and later).
 *
 * One entry point registers every handler so the modules share state and run
 * in a fixed order. Everything is inert for models of other providers. The
 * first block is zero-config: the session defaults `/glm apply` would persist,
 * applied at runtime.
 */
import { getAgentDir, type ExtensionAPI, type SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { persistAtStart } from "./autopersist.ts";
import { applyBootstrap, cliFlags, kitCompactThreshold, kitThinkingLevel, shouldCompact } from "./bootstrap.ts";
import { loadConfig, type GlmConfig } from "./config.ts";
import { pendingSettings, recommendedSettings, registerGlmCommand, reloadConfig } from "./command.ts";
import { CONTINUE_CUSTOM_TYPE, CONTINUE_TEXT, outputRoom, shouldContinue } from "./continue.ts";
import { trackToolResult } from "./doom-loop.ts";
import { guardThinking } from "./guard.ts";
import { MICROCOMPACT_CUSTOM_TYPE, formatMicrocompact, planMicrocompact } from "./microcompact.ts";
import { observeOutput, requestedModelId } from "./output.ts";
import { registerRouter } from "./router.ts";
import { contextPressure } from "./settings.ts";
import { createState, isGlm, noteModel, resetRunState, routedModel, type GlmRuntime, type MicrocompactRecord } from "./state.ts";

/**
 * One entry point registers every handler so the modules share state and run
 * in a fixed order. The zero-config block at the top runs for every session;
 * the tuning after it is inert for models of other providers. Under the
 * router's virtual model pi routes each request first; the handlers then
 * reason about the physical model from the payload.
 */
export default function glm(pi: ExtensionAPI): void {
	const runtime: GlmRuntime = { pi, config: loadConfig({ agentDir: getAgentDir() }), state: createState() };
	const { state } = runtime;

	// --- zero-config: tools, startup model, thinking level, compaction room, the settings file ---

	pi.on("session_start", async (event, ctx) => {
		const notes = await applyBootstrap(pi, ctx, runtime, event.reason);
		// Once, into a settings.json that has none of the recommended keys yet; the file is read again on /reload.
		const written = persistAtStart(ctx, runtime, event.reason);
		if (written) notes.push(written.note);
		if (event.reason !== "startup" || !ctx.hasUI) return;
		if (written) {
			ctx.ui.notify(`glm: ${written.note}`, written.level);
			return;
		}
		// Written earlier in this session: the file is ahead of the effective settings until /reload.
		if (runtime.state.settingsWritten) return;
		// One line at launch while the file is kept by hand and lacks the rest (timeouts, retries, compaction room).
		const pending = pendingSettings(ctx.model, runtime.config, pi.getSettings(), (ref) => ctx.modelRegistry.find(ref.provider, ref.id));
		if (pending.length === 0) return;
		const on = notes.length ? ` (${notes.join(", ")})` : " on";
		ctx.ui.notify(`glm: session defaults${on}; glm apply writes ${pending.length === 1 ? pending[0] : `${pending.length} values`} into settings.json`, "info");
	});

	pi.on("model_select", (event) => {
		noteModel(state, event.model);
		const level = kitThinkingLevel(event.model, runtime.config, pi.getSettings(), cliFlags());
		if (level) pi.setThinkingLevel(level);
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (!runtime.config.setup.compact || ctx.mode !== "tui") return;
		const model = ctx.model;
		if (!isGlm(model, runtime.config)) return;
		const threshold = kitCompactThreshold(pi.getSettings(), routedModel(ctx, model, state));
		if (shouldCompact(threshold, ctx.getContextUsage()?.tokens)) ctx.compact();
	});

	// --- request and turn tuning ---

	pi.on("before_provider_request", (event, ctx) => {
		const model = ctx.model;
		if (!isGlm(model, runtime.config)) return undefined;
		noteModel(state, model, requestedModelId(event.payload));
		state.lastOutput = observeOutput(pi, ctx, routedModel(ctx, model, state), event.payload);
		const guard = guardThinking(event.payload, model, runtime.config.guard.enabled);
		if (!guard.changed) return undefined;
		state.lastGuard = { originalThinking: guard.originalThinking, at: Date.now() };
		return guard.payload;
	});

	pi.on("turn_end", (event, ctx) => {
		const model = ctx.model;
		if (!isGlm(model, runtime.config)) return undefined;
		// The router keeps a turn on the model that answered; its window and compaction override apply.
		const target = routedModel(ctx, model, state);
		const tokens = ctx.getContextUsage()?.tokens;
		const entries: SessionBoundaryDraft[] = [];
		let freed = 0;
		if (!state.summarizing) {
			const plan = planMicrocompact(ctx.sessionManager.buildSessionProjection(), runtime.config.microcompact, contextPressure(pi, target, tokens));
			if (plan.record) {
				freed = plan.record.tokensSaved;
				state.microcompactTotal += 1;
				state.microcompactTokensSaved += plan.record.tokensSaved;
				state.lastMicrocompact = plan.record;
				entries.push(...plan.edits, { type: "custom", customType: MICROCOMPACT_CUSTOM_TYPE, data: plan.record });
			}
		}
		// Room as the next request sees it: after microcompact's edits, which are appended below.
		const room = outputRoom(target, tokens === undefined || tokens === null ? tokens : Math.max(0, tokens - freed));
		const decision = shouldContinue(event.message, runtime.config.continue, state.continueCount, room);
		if (decision.continue) {
			state.continueCount += 1;
			state.continueTotal += 1;
			entries.push({ type: "custom_message", customType: CONTINUE_CUSTOM_TYPE, content: CONTINUE_TEXT, display: false });
		}
		if (entries.length === 0) return undefined;
		return { entries, continue: decision.continue };
	});

	pi.on("agent_start", () => resetRunState(state));

	pi.on("tool_result", (event, ctx) => {
		if (!isGlm(ctx.model, runtime.config)) return undefined;
		const decision = trackToolResult(event, runtime.config.doomLoop, state);
		return decision.content ? { content: decision.content } : undefined;
	});

	pi.on("session_before_compact", () => { state.summarizing = true; });
	pi.on("session_before_tree", () => { state.summarizing = true; });
	pi.on("session_compact", () => { state.summarizing = false; });
	pi.on("session_compact_failed", () => { state.summarizing = false; });
	pi.on("session_tree", () => { state.summarizing = false; });

	pi.registerEntryRenderer<MicrocompactRecord>(MICROCOMPACT_CUSTOM_TYPE, (entry, _options, theme) => {
		if (!entry.data) return undefined;
		return new Text(theme.fg("dim", formatMicrocompact(entry.data)), 0, 0);
	});

	registerRouter(pi, runtime);
	registerGlmCommand(pi, runtime, () => reloadConfig(runtime));
}
