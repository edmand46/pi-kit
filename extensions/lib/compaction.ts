/**
 * pi's compaction settings for a model, resolved the way pi's settings
 * manager resolves them: the model override, then the ordinary value, then
 * pi's default. Shared by the extensions that reason about compaction.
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
export type CompactionSection = Override & { modelOverrides?: Record<string, CompactionModelOverride | undefined> };

function booleanFrom(...values: Array<unknown>): boolean {
	return values.find((value): value is boolean => typeof value === "boolean") ?? true;
}

function tokensFrom(...values: Array<unknown>): number {
	return values.find((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ?? 0;
}

/** `provider/model-id`, the key pi's settings use. */
export function modelKey(model: Model<any>): string {
	return `${model.provider}/${model.id}`;
}

export function compactionSettingsFor(pi: Pick<ExtensionAPI, "getSettings">, model: Model<any> | undefined): ResolvedCompaction {
	const compaction = (pi.getSettings() as { compaction?: CompactionSection } | undefined)?.compaction ?? {};
	const override = model ? (compaction.modelOverrides?.[modelKey(model)] as Override | undefined) : undefined;
	const defaults = DEFAULT_COMPACTION_SETTINGS as Partial<ResolvedCompaction>;
	return {
		enabled: booleanFrom(override?.enabled, compaction.enabled, defaults.enabled),
		reserveTokens: tokensFrom(override?.reserveTokens, compaction.reserveTokens, defaults.reserveTokens),
		keepRecentTokens: tokensFrom(override?.keepRecentTokens, compaction.keepRecentTokens, defaults.keepRecentTokens),
	};
}
