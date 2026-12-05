/**
 * pi settings the glm modules reason about, resolved the way pi's settings
 * manager resolves them for the current model: model override, then the
 * ordinary value, then pi's default.
 */
import { DEFAULT_COMPACTION_SETTINGS, type CompactionModelOverride, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";

/** pi's compaction settings with every field resolved to a concrete value. */
export interface ResolvedCompaction {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
}

type Override = Partial<Record<keyof ResolvedCompaction, unknown>>;
type CompactionSection = Override & { modelOverrides?: Record<string, CompactionModelOverride | undefined> };

function settingsCompaction(pi: ExtensionAPI): CompactionSection {
	const settings = pi.getSettings() as { compaction?: CompactionSection } | undefined;
	return settings?.compaction ?? {};
}

function booleanFrom(...values: Array<unknown>): boolean {
	return values.find((value): value is boolean => typeof value === "boolean") ?? true;
}

function tokensFrom(...values: Array<unknown>): number {
	return values.find((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ?? 0;
}

export function compactionSettingsFor(pi: ExtensionAPI, model: Model<any> | undefined): ResolvedCompaction {
	const compaction = settingsCompaction(pi);
	const override = model ? (compaction.modelOverrides?.[`${model.provider}/${model.id}`] as Override | undefined) : undefined;
	const defaults = DEFAULT_COMPACTION_SETTINGS as Partial<ResolvedCompaction>;
	return {
		enabled: booleanFrom(override?.enabled, compaction.enabled, defaults.enabled),
		reserveTokens: tokensFrom(override?.reserveTokens, compaction.reserveTokens, defaults.reserveTokens),
		keepRecentTokens: tokensFrom(override?.keepRecentTokens, compaction.keepRecentTokens, defaults.keepRecentTokens),
	};
}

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

/** `compaction.modelOverrides` entry `/glm apply` prints for a GLM model: room for a full answer. */
export function recommendedCompactionOverride(model: Model<any>): { reserveTokens: number } {
	const piDefault = tokensFrom(DEFAULT_COMPACTION_SETTINGS.reserveTokens);
	return { reserveTokens: Math.max(model.maxTokens ?? 0, piDefault) };
}
