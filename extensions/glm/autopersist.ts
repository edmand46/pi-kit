/**
 * The kit writes the recommended settings once, by itself: at a session's
 * start in the TUI, while the agent directory's settings.json holds none of
 * them yet. A file that already has some of them is kept by hand and left
 * alone; `/glm apply` stays for that case and for a re-apply. The write is
 * reported in the transcript and applies on `/reload` or the next start.
 */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { recommendedSettings, withDefaultTools } from "./command.ts";
import type { GlmConfig } from "./config.ts";
import { diffKeys, hasAnyKey, persistRecommended, readSettingsFile, type Tree } from "./persist.ts";
import { isGlm, type GlmRuntime } from "./state.ts";

export interface PersistInput {
	reason: string;
	hasUI: boolean;
	persist: boolean;
	model: Model<any> | undefined;
	config: GlmConfig;
	/** The file's contents as they are; undefined when there is no file. */
	current: Tree | undefined;
	recommended: Tree;
}

export type PersistDecision = { ok: true } | { ok: false; why: string };

/** Whether the kit writes at this start. Only in the TUI (a headless run has nowhere to say so), only for a GLM model, and only into a file that has none of the recommended keys yet. */
export function shouldPersist(input: PersistInput): PersistDecision {
	if (input.reason !== "startup") return { ok: false, why: "not a startup" };
	if (!input.hasUI) return { ok: false, why: "no UI to report the write" };
	if (!input.persist) return { ok: false, why: "setup.persist is off" };
	if (!input.model || !isGlm(input.model, input.config)) return { ok: false, why: "not a GLM model" };
	const current = input.current ?? {};
	if (diffKeys(current, input.recommended).length === 0) return { ok: false, why: "already has the recommended values" };
	// `defaultTools` is the kit's own runtime change, not a sign of a hand-kept file.
	if (hasAnyKey(current, input.recommended, ["defaultTools"])) return { ok: false, why: "the file is kept by hand" };
	return { ok: true };
}

export interface PersistOutcome {
	note: string;
	level: "info" | "warning";
}

/**
 * Session start: write the recommended settings for the selected model when
 * `shouldPersist` says so. Returns the line to show, or undefined when there
 * was nothing to do.
 */
export function persistAtStart(
	ctx: { hasUI?: boolean; model?: Model<any>; modelRegistry: { find(provider: string, id: string): Model<any> | undefined } },
	runtime: GlmRuntime,
	reason: string,
	agentDir: string = getAgentDir(),
): PersistOutcome | undefined {
	const { config, state } = runtime;
	const model = state.startupModel ?? ctx.model;
	if (reason !== "startup" || ctx.hasUI !== true || !config.setup.persist || !model || !isGlm(model, config)) return undefined;
	try {
		const current = readSettingsFile(agentDir);
		const recommended = withDefaultTools(recommendedSettings(model, config, (ref) => ctx.modelRegistry.find(ref.provider, ref.id)), agentDir);
		if (!shouldPersist({ reason, hasUI: true, persist: true, model, config, current, recommended }).ok) return undefined;
		const result = persistRecommended(agentDir, recommended);
		if (result.changed.length === 0) return undefined;
		state.settingsWritten = result.changed;
		return { note: `settings.json: wrote ${result.changed.join(", ")} — /reload applies it`, level: "info" };
	} catch (error) {
		return { note: `settings.json left untouched: ${error instanceof Error ? error.message : String(error)}`, level: "warning" };
	}
}
