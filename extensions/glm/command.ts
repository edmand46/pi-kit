/**
 * `/glm` — status of the GLM modules, `apply` for the recommended thinking
 * level and settings, `reload` for glm.json. Pure formatters live here so they
 * can be tested without a terminal.
 */
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { configPath, loadConfig, type GlmConfig } from "./config.ts";
import { compactionSettingsFor, contextPressure, recommendedCompactionOverride } from "./settings.ts";
import { isGlm, type GlmRuntime, type GlmState } from "./state.ts";

export const GLM_COMMAND = "glm";
export const GLM_USAGE = "glm — status · glm apply · glm reload (config: glm.json in the agent directory)";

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

export function statusLines(runtime: GlmRuntime, ctx: Pick<ExtensionCommandContext, "model" | "getContextUsage">, config: GlmConfig, state: GlmState, configFile: string): string[] {
	const model = ctx.model;
	const usage = ctx.getContextUsage();
	const pressure = contextPressure(runtime.pi, model, usage?.tokens);
	const compaction = model ? compactionSettingsFor(runtime.pi, model) : undefined;
	const lines: string[] = [`glm · ${modelKey(model)}`];
	if (model) {
		const window = formatTokens(model.contextWindow);
		const tokens = usage?.tokens;
		const of = compaction ? ` · compaction threshold ${formatTokens(Math.max(0, (model.contextWindow ?? 0) - compaction.reserveTokens))}` : "";
		lines.push(`context ${formatTokens(tokens)} / ${window}${of}`);
		lines.push(`pressure ${percent(pressure)} · microcompact at ${percent(config.microcompact.pressureRatio)}${state.lastOutput?.maxTokens !== undefined ? ` · last max_tokens ${formatTokens(state.lastOutput.maxTokens)}` : ""}`);
	}
	lines.push(`continue ${state.continueCount} this run / ${state.continueTotal} total (max ${config.continue.maxPerTurn} per run) · microcompact ${state.microcompactTotal} this session${state.microcompactTokensSaved ? `, ${formatTokens(state.microcompactTokensSaved)} tokens saved` : ""} · doom-loop reminders ${state.remindersTotal}`);
	const guard = state.lastGuard ? `last rewrite ${new Date(state.lastGuard.at).toLocaleTimeString()}: thinking ${JSON.stringify(state.lastGuard.originalThinking)} → enabled` : "no rewrites yet";
	lines.push(`guard ${onOff(config.guard.enabled)} — ${guard}`);
	lines.push(`${model && isGlm(model, config) ? "active" : "inactive for this model"} · ${config.providers.join(", ")}${config.baseUrlHosts.length ? ` or hosts ${config.baseUrlHosts.join(", ")}` : ""} · ${configFile}`);
	lines.push("glm apply · glm reload");
	return lines;
}

function onOff(enabled: boolean): string {
	return enabled ? "on" : "off";
}

/** Recommended thinking level: the model's top level, else the highest it maps. */
export function recommendedThinkingLevel(model: Model<any> | undefined): ThinkingLevel | undefined {
	const map = model?.thinkingLevelMap as Partial<Record<string, string | null>> | undefined;
	if (!map) return undefined;
	for (const level of ["max", "xhigh", "high", "medium", "low", "minimal"] as ThinkingLevel[]) {
		if (map[level] !== undefined && map[level] !== null) return level;
	}
	return undefined;
}

/** Settings snippet `/glm apply` prints for the user to paste into settings.json. */
export function recommendedSettings(model: Model<any>): Record<string, unknown> {
	return {
		compaction: { modelOverrides: { [`${model.provider}/${model.id}`]: recommendedCompactionOverride(model) } },
		httpIdleTimeoutMs: 600_000,
		retry: { maxRetries: 10 },
	};
}

export function applyLines(model: Model<any> | undefined, currentLevel: string | undefined, applied: ThinkingLevel | undefined): string[] {
	const level = recommendedThinkingLevel(model);
	if (!model) return ["glm apply: no model selected"];
	const lines: string[] = [];
	if (level && applied === level) lines.push(`thinking level set to ${level}${currentLevel && currentLevel !== level ? ` (was ${currentLevel})` : ""}`);
	else lines.push(`thinking level left at ${applied ?? currentLevel ?? "?"} — model offers ${level ? `up to ${level}` : "no thinking levels"}`);
	lines.push("add to settings.json for a full-length answer inside the window:");
	lines.push(JSON.stringify(recommendedSettings(model), null, 2));
	return lines;
}

export function registerGlmCommand(pi: ExtensionAPI, runtime: GlmRuntime, reload: () => void): void {
	pi.registerCommand(GLM_COMMAND, {
		description: "GLM modules: status (default), `apply` recommended thinking level and settings, `reload` glm.json",
		handler: async (args, ctx) => {
			const sub = args.trim().split(/\s+/)[0] ?? "";
			if (sub === "reload") {
				reload();
				ctx.ui.notify(`glm: reloaded ${configPath(getAgentDir())}`, "info");
				return;
			}
			if (sub === "apply") {
				const level = recommendedThinkingLevel(ctx.model);
				const current = pi.getThinkingLevel();
				if (level) pi.setThinkingLevel(level as Exclude<ThinkingLevel, "off">);
				for (const line of applyLines(ctx.model, current, level)) ctx.ui.notify(line, "info");
				return;
			}
			if (sub) {
				ctx.ui.notify(GLM_USAGE, "warning");
				return;
			}
			for (const line of statusLines(runtime, ctx, runtime.config, runtime.state, configPath(getAgentDir()))) ctx.ui.notify(line, "info");
		},
	});
}

/** Re-read glm.json from the agent directory into the runtime. */
export function reloadConfig(runtime: GlmRuntime): void {
	runtime.config = loadConfig({ agentDir: getAgentDir() });
}
