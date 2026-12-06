/**
 * `/glm` — status of the GLM modules, `apply` for the recommended thinking
 * level and settings (written into settings.json), `reload` for glm.json. Pure
 * formatters live here so they can be tested without a terminal.
 */
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { cliFlags, kitThinkingLevel, type CliFlags } from "./bootstrap.ts";
import { configPath, DEFAULT_SETUP_TOOLS, loadConfig, TOP_LANE, type GlmConfig, type RouterConfig } from "./config.ts";
import { diffKeys, persistRecommended, readSettingsFile, type PersistResult } from "./persist.ts";
import { parseModelRef, refOf, type FindModel, type ModelRef } from "./router.ts";
import { compactionThreshold, contextPressure, recommendedCompactionOverride, recommendedThinkingLevel } from "./settings.ts";
import { isGlm, isVirtual, routedModel, type GlmRuntime } from "./state.ts";

export const GLM_COMMAND = "glm";
export const GLM_USAGE = "glm — status · glm apply · glm reload (config: glm.json in the agent directory)";
const HTTP_IDLE_TIMEOUT_MS = 600_000;
const MAX_RETRIES = 10;

const MIB = 1_000_000;

function formatTokens(tokens: number | undefined | null): string {
	if (tokens === undefined || tokens === null) return "?";
	if (tokens >= MIB) return `${(tokens / MIB).toFixed(1)}M`;
	if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
	return `${tokens}`;
}

function percent(ratio: number | undefined): string {
	return ratio === undefined ? "?" : `${(ratio * 100).toFixed(ratio < 0.1 ? 1 : 0)}%`;
}

function modelKey(model: Model<any> | undefined): string {
	return model ? `${model.provider}/${model.id}` : "no model";
}

type StatusContext = Pick<ExtensionCommandContext, "model" | "getContextUsage" | "modelRegistry">;

/** One line per module; the context line and the router line describe the model that answers. */
export function statusLines(runtime: GlmRuntime, ctx: StatusContext, configFile: string): string[] {
	const { config, state } = runtime;
	const model = ctx.model;
	const usage = ctx.getContextUsage();
	const target = model ? routedModel(ctx, model, state) : undefined;
	const pressure = contextPressure(runtime.pi, target, usage?.tokens);
	const lines: string[] = [`glm · ${modelKey(model)}`];
	if (target) {
		const window = formatTokens(target.contextWindow);
		const of = ` · compaction threshold ${formatTokens(compactionThreshold(runtime.pi, target))}`;
		lines.push(`context ${formatTokens(usage?.tokens)} / ${window}${of}`);
	}
	if (model && isVirtual(model) && isGlm(model, config)) lines.push(routerLine(config.router, state));
	lines.push(`pressure ${percent(pressure)} · microcompact at ${percent(config.microcompact.pressureRatio)}${state.lastOutput?.maxTokens !== undefined ? ` · last max_tokens ${formatTokens(state.lastOutput.maxTokens)}` : ""}`);
	lines.push(`continue ${state.continueCount} this run / ${state.continueTotal} total (max ${config.continue.maxPerTurn} per run)`);
	lines.push(`microcompact ${state.microcompactTotal} this session${state.microcompactTokensSaved ? `, ${formatTokens(state.microcompactTokensSaved)} tokens saved` : ""}`);
	lines.push(`doom-loop reminders ${state.remindersTotal}`);
	const guard = state.lastGuard ? `last rewrite ${new Date(state.lastGuard.at).toLocaleTimeString()}: thinking ${JSON.stringify(state.lastGuard.originalThinking)} → enabled` : "no rewrites yet";
	lines.push(`guard ${onOff(config.guard.enabled)} — ${guard}`);
	lines.push(`${model && isGlm(model, config) ? "active" : "inactive for this model"} · ${config.providers.join(", ")}${config.baseUrlHosts.length ? ` or hosts ${config.baseUrlHosts.join(", ")}` : ""} · ${configFile}`);
	const pending = pendingSettings(model, config, runtime.pi.getSettings(), (ref) => ctx.modelRegistry.find(ref.provider, ref.id));
	const written = state.settingsWritten ?? [];
	lines.push(
		pending.length === 0
			? "glm apply · glm reload"
			: written.length > 0
				? `settings.json written at start (${written.length} ${written.length === 1 ? "key" : "keys"}) — /reload applies it · glm reload`
				: `glm apply — settings.json lacks ${pending.join(", ")} · glm reload`,
	);
	return lines;
}

function routerLine(router: RouterConfig, state: GlmRuntime["state"]): string {
	const main = parseModelRef(router.main);
	const flash = parseModelRef(router.flash);
	return `router ${router.id} · low → ${flash?.id ?? router.flash} · ${TOP_LANE} → ${main?.id ?? router.main} · summaries ${router.summaries}:${router.summaryLevel}${router.degradeAfterEdit ? " · flash after the first edit" : ""} · last request ${state.lastPhysical ?? "none yet"}`;
}

function onOff(enabled: boolean): string {
	return enabled ? "on" : "off";
}

/** Recommended thinking level for the selected model when the settings name none. */
export function kitLevel(model: Model<any> | undefined, config: GlmConfig, flags: CliFlags = cliFlags()): ThinkingLevel | undefined {
	return kitThinkingLevel(model, config, {}, flags);
}

/**
 * Settings `/glm apply` writes. Under the router: it as the default model, both
 * physical models with their compaction room and thinking level, and the
 * timeout and retry values; for a single model, just its own entries.
 */
export function recommendedSettings(model: Model<any> | undefined, config: GlmConfig, find: FindModel = () => undefined): Record<string, unknown> {
	const virtual = model && isVirtual(model) ? model : undefined;
	const flash = parseModelRef(config.router.flash);
	const main = parseModelRef(config.router.main);
	const targets: ModelRef[] = virtual
		? [main, flash].filter((ref): ref is ModelRef => ref !== undefined)
		: model
			? [refOf(model)]
			: [];
	const modelOverrides: Record<string, unknown> = {};
	const modelThinkingLevels: Record<string, string> = {};
	for (const ref of targets) {
		const physical = model && model.provider === ref.provider && model.id === ref.id ? model : find(ref);
		if (!physical) continue;
		modelOverrides[`${ref.provider}/${ref.id}`] = recommendedCompactionOverride(physical);
		const lane = virtual && flash && flash.provider === ref.provider && flash.id === ref.id;
		modelThinkingLevels[`${ref.provider}/${ref.id}`] = lane ? "high" : (recommendedThinkingLevel(physical) ?? TOP_LANE);
	}
	const settings: Record<string, unknown> = {};
	if (virtual) {
		settings.defaultProvider = virtual.provider;
		settings.defaultModel = virtual.id;
		modelThinkingLevels[`${virtual.provider}/${virtual.id}`] = TOP_LANE;
		settings.modelThinkingLevels = modelThinkingLevels;
		// pi compacts the virtual selection on its own threshold; give it the same room.
		modelOverrides[`${main?.provider ?? virtual.provider}/${virtual.id}`] = { reserveTokens: config.router.maxTokens, keepRecentTokens: recommendedCompactionOverride(virtual).keepRecentTokens };
	}
	settings.compaction = { modelOverrides };
	settings.httpIdleTimeoutMs = HTTP_IDLE_TIMEOUT_MS;
	settings.retry = { maxRetries: MAX_RETRIES };
	if (virtual) settings.notices = { cacheMisses: true };
	return settings;
}

/** Dotted keys of the recommended settings the effective settings lack; empty once `glm apply` has run. */
export function pendingSettings(model: Model<any> | undefined, config: GlmConfig, current: unknown, find: FindModel = () => undefined): string[] {
	return diffKeys(current, recommendedSettings(model, config, find));
}

/** What `glm apply` did, one line each. */
export function applyLines(level: ThinkingLevel | undefined, currentLevel: string | undefined, model: Model<any> | undefined, result: PersistResult): string[] {
	const lines: string[] = [];
	lines.push(level && currentLevel !== level ? `thinking level set to ${level} (was ${currentLevel ?? "?"})` : `thinking level left at ${currentLevel ?? "?"}`);
	lines.push(result.changed.length === 0 ? `settings.json already has the recommended values — ${result.path}` : `wrote ${result.changed.join(", ")} — ${result.path}; /reload applies it`);
	if (model && isVirtual(model)) lines.push("Shift+Tab switches lanes");
	return lines;
}

/** The recommended settings plus the tool list, which is only written when the file names none. */
export function withDefaultTools(recommended: Record<string, unknown>, agentDir: string): Record<string, unknown> {
	if (readSettingsFile(agentDir)?.defaultTools !== undefined) return recommended;
	return { ...recommended, defaultTools: DEFAULT_SETUP_TOOLS.map((name) => `+${name}`) };
}

export function registerGlmCommand(pi: ExtensionAPI, runtime: GlmRuntime, reload: () => void): void {
	pi.registerCommand(GLM_COMMAND, {
		description: "GLM modules: status (default), `apply` writes the recommended settings into settings.json, `reload` glm.json",
		handler: async (args, ctx) => {
			const sub = args.trim().split(/\s+/)[0] ?? "";
			if (sub === "reload") {
				reload();
				ctx.ui.notify(`glm: reloaded ${configPath(getAgentDir())}${runtime.config.router.enabled ? " — router id and enabled need /reload" : ""}`, "info");
				return;
			}
			if (sub === "apply") {
				const level = recommendedThinkingLevel(ctx.model) ?? kitLevel(ctx.model, runtime.config);
				const current = pi.getThinkingLevel();
				if (level) pi.setThinkingLevel(level as Exclude<ThinkingLevel, "off">);
				const find: FindModel = (ref) => ctx.modelRegistry.find(ref.provider, ref.id);
				try {
					const result = persistRecommended(getAgentDir(), withDefaultTools(recommendedSettings(ctx.model, runtime.config, find), getAgentDir()));
					for (const line of applyLines(level, current, ctx.model, result)) ctx.ui.notify(line, "info");
				} catch (error) {
					ctx.ui.notify(`glm apply: ${error instanceof Error ? error.message : String(error)} — settings.json left untouched`, "error");
				}
				return;
			}
			if (sub) {
				ctx.ui.notify(GLM_USAGE, "warning");
				return;
			}
			for (const line of statusLines(runtime, ctx, configPath(getAgentDir()))) ctx.ui.notify(line, "info");
		},
	});
}

/** Re-read glm.json from the agent directory into the runtime. */
export function reloadConfig(runtime: GlmRuntime): void {
	runtime.config = loadConfig({ agentDir: getAgentDir() });
}
