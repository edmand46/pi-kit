/**
 * pi settings the glm modules reason about, resolved the way pi's settings
 * manager resolves them for the current model (see `extensions/lib/compaction.ts`).
 */
import { DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { compactionSettingsFor, type ResolvedCompaction } from "../lib/compaction.ts";
import { TOP_LANE } from "./config.ts";

export { compactionSettingsFor, type ResolvedCompaction };

/** pi's compaction threshold for a model: context window minus the reserve. At least 1 token. */
export function compactionThreshold(pi: ExtensionAPI, model: Model<any>): number {
	return Math.max(1, (model.contextWindow ?? 0) - compactionSettingsFor(pi, model).reserveTokens);
}

/**
 * Context pressure as pi's compaction sees it: context tokens over pi's
 * compaction threshold. Undefined until pi has a usage estimate.
 */
export function contextPressure(pi: ExtensionAPI, model: Model<any> | undefined, tokens: number | null | undefined): number | undefined {
	if (!model || tokens === undefined || tokens === null || !(model.contextWindow > 0)) return undefined;
	return tokens / compactionThreshold(pi, model);
}

/** Recommended thinking level: the router's top lane when the model offers it, else the model's top level. */
export function recommendedThinkingLevel(model: Model<any> | undefined): ThinkingLevel | undefined {
	const map = model?.thinkingLevelMap as Partial<Record<string, string | null>> | undefined;
	if (!map) return undefined;
	if (map[TOP_LANE] !== undefined && map[TOP_LANE] !== null) return TOP_LANE;
	for (const level of ["max", "xhigh", "high", "medium", "low", "minimal"] as ThinkingLevel[]) {
		if (map[level] !== undefined && map[level] !== null) return level;
	}
	return undefined;
}

/** `compaction.modelOverrides` entry `/glm apply` writes for a GLM model: room for a full answer, and up to this many recent tokens kept verbatim (an eighth of the window at most, so small windows still compact). */
export const RECOMMENDED_KEEP_RECENT_TOKENS = 65_536;

export function recommendedCompactionOverride(model: Model<any>): { reserveTokens: number; keepRecentTokens: number } {
	const piDefault = DEFAULT_COMPACTION_SETTINGS as Partial<ResolvedCompaction>;
	const window = model.contextWindow ?? 0;
	return {
		reserveTokens: Math.max(model.maxTokens ?? 0, piDefault.reserveTokens ?? 0),
		keepRecentTokens: window > 0 ? Math.min(RECOMMENDED_KEEP_RECENT_TOKENS, Math.floor(window / 8)) : (piDefault.keepRecentTokens ?? 0),
	};
}
