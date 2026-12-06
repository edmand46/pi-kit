/**
 * Zero-config: at session start the kit applies what `/glm apply` persists,
 * wherever pi lets an extension do it at runtime — the tool set, the startup
 * model, its thinking level and the compaction room. An explicit choice always
 * wins: a CLI flag, a settings key, or `glm.json`.
 */
import type { ExtensionAPI, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { TOP_LANE, type GlmConfig } from "./config.ts";
import { keyOf, parseModelRef, refOf } from "./router.ts";
import { recommendedCompactionOverride, recommendedThinkingLevel } from "./settings.ts";
import { isGlm, isVirtual, type GlmRuntime } from "./state.ts";

/** CLI flags that already answer a question the kit would otherwise answer itself. */
export interface CliFlags {
	model: boolean;
	thinking: boolean;
	tools: boolean;
}

export function cliFlags(argv: string[] = process.argv): CliFlags {
	const has = (...names: string[]) => argv.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)));
	return {
		model: has("--model", "--models", "--provider"),
		thinking: has("--thinking"),
		tools: has("--tools", "-t", "--exclude-tools", "-xt", "--no-tools", "-nt", "--no-builtin-tools", "-nbt"),
	};
}

/** Wanted tools that are registered but not active. */
export function missingTools(all: string[], active: string[], wanted: string[]): string[] {
	const registered = new Set(all);
	const current = new Set(active);
	return wanted.filter((name) => registered.has(name) && !current.has(name));
}

export interface ModelChoice {
	settings: {
		defaultModel?: string;
		defaultProvider?: string;
		enabledModels?: string[];
	};
	flags: CliFlags;
	router: Pick<GlmConfig["router"], "enabled" | "id" | "main">;
	model: Model<any> | undefined;
}

/** `provider/model-id` against pi's enabled-model patterns: `*` matches anything, case aside. */
function enabledBy(patterns: string[] | undefined, ref: string): boolean {
	if (!patterns || patterns.length === 0) return true;
	const lower = ref.toLowerCase();
	return patterns.some((pattern) => new RegExp(`^${pattern.toLowerCase().split("*").map(escapeRegExp).join(".*")}$`).test(lower));
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Select the virtual model at start: the router is on, nothing else chose a model, and it is not selected already. */
export function shouldSelectModel(choice: ModelChoice): boolean {
	const { router } = choice;
	if (!router.enabled || choice.flags.model) return false;
	if (choice.settings.defaultModel !== undefined || choice.settings.defaultProvider !== undefined) return false;
	if (choice.model && isVirtual(choice.model) && choice.model.id === router.id) return false;
	const main = parseModelRef(router.main);
	if (!main) return false;
	return enabledBy(choice.settings.enabledModels, `${main.provider}/${router.id}`);
}

export interface ThinkingSettings {
	modelThinkingLevels?: Record<string, string>;
	defaultThinkingLevel?: string;
}

/**
 * Thinking level for a GLM model the settings name none for: `high` under the
 * router and on its flash lane, else the model's top level. Undefined when
 * the settings already decide, or `--thinking` was given.
 */
export function kitThinkingLevel(model: Model<any> | undefined, config: GlmConfig, settings: ThinkingSettings, flags: CliFlags): ThinkingLevel | undefined {
	if (!model || !config.setup.thinking || flags.thinking || !isGlm(model, config)) return undefined;
	if (settings.modelThinkingLevels?.[keyOf(refOf(model))] !== undefined || settings.defaultThinkingLevel !== undefined) return undefined;
	if (isVirtual(model)) return TOP_LANE;
	const flash = parseModelRef(config.router.flash);
	return flash && flash.provider === model.provider && flash.id === model.id ? TOP_LANE : recommendedThinkingLevel(model);
}

/**
 * Context size past which the kit compacts at the end of a run: the window
 * minus room for a full answer. Undefined when the settings set a reserve — a
 * model override or the global `compaction.reserveTokens` — so pi compacts on
 * its own; also when the model has no window.
 */
export function kitCompactThreshold(settings: { compaction?: { reserveTokens?: number; modelOverrides?: Record<string, unknown> } }, model: Model<any> | undefined): number | undefined {
	if (!model || !(model.contextWindow > 0)) return undefined;
	const compaction = settings.compaction;
	if (compaction?.modelOverrides?.[keyOf(refOf(model))] !== undefined || compaction?.reserveTokens !== undefined) return undefined;
	return Math.max(1, model.contextWindow - recommendedCompactionOverride(model).reserveTokens);
}

export function shouldCompact(threshold: number | undefined, tokens: number | null | undefined): boolean {
	return threshold !== undefined && tokens !== undefined && tokens !== null && tokens > threshold;
}

/**
 * Session start: switch the tools on and, on a fresh start, select the router's
 * model. Returns what it did, for the status line. A resumed or forked session
 * keeps the model it was left on.
 */
export async function applyBootstrap(pi: ExtensionAPI, ctx: { model: Model<any> | undefined; modelRegistry: { find(provider: string, id: string): Model<any> | undefined } }, runtime: GlmRuntime, reason: SessionStartEvent["reason"], flags: CliFlags = cliFlags()): Promise<string[]> {
	const { config } = runtime;
	const notes: string[] = [];
	if (!config.setup.enabled || process.env.PIKIT_SUBAGENT) return notes;
	if (!flags.tools) {
		const add = missingTools(pi.getAllTools().map((tool) => tool.name), pi.getActiveTools(), config.setup.tools);
		if (add.length > 0) {
			pi.setActiveTools([...pi.getActiveTools(), ...add]);
			notes.push(`tools +${add.join(" +")}`);
		}
	}
	if (reason !== "startup" && reason !== "new" && reason !== "reload") return notes;
	if (!config.setup.model || !shouldSelectModel({ settings: pi.getSettings(), flags, router: config.router, model: ctx.model })) return notes;
	const main = parseModelRef(config.router.main);
	const virtual = main ? ctx.modelRegistry.find(main.provider, config.router.id) : undefined;
	if (virtual && (await pi.setModel(virtual))) {
		runtime.state.startupModel = virtual;
		notes.push(`${virtual.provider}/${virtual.id} selected`);
	}
	return notes;
}
