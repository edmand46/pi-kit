/**
 * glm configuration: `glm.json` in the pi agent directory, merged over
 * defaults. Invalid values fall back to the default silently; `/glm` shows the
 * effective configuration.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const CONFIG_FILE_NAME = "glm.json";

/** Providers whose models glm tunes, by id. */
export const DEFAULT_PROVIDERS = ["zai", "zai-coding-cn"] as const;

/**
 * Hosts of custom OpenAI-compatible providers that point at Z.ai. Together with
 * `providers` these decide whether the modules are active for the current model.
 */
export const DEFAULT_BASE_URL_HOSTS = ["api.z.ai", "open.bigmodel.cn"] as const;

/** Tools whose old results microcompact may clear. MCP tools and image results are never touched. */
export const DEFAULT_COMPACTABLE_TOOLS = ["read", "bash", "grep", "find", "ls", "edit", "write", "powershell"] as const;

export interface GlmConfig {
	/** Active for these provider ids. */
	providers: string[];
	/** Also active for OpenAI-compatible models whose base URL host is listed here. */
	baseUrlHosts: string[];
	guard: {
		enabled: boolean;
	};
	continue: {
		enabled: boolean;
		/** Hidden continue messages per run; the next truncated response ends the run. */
		maxPerTurn: number;
		/** Do not continue when the request's `max_tokens` leaves less output room than this. */
		minRoomTokens: number;
	};
	microcompact: {
		enabled: boolean;
		/** Fraction of pi's compaction threshold at which old tool results are cleared. */
		pressureRatio: number;
		/** Assistant tool-call rounds whose results stay intact. */
		keepGroups: number;
		/** Skip clearing when it would free fewer tokens. */
		minSavingsTokens: number;
		/** Tool names whose text results may be cleared. */
		compactableTools: string[];
	};
	doomLoop: {
		enabled: boolean;
		/** Consecutive identical calls that trigger one reminder. */
		threshold: number;
		/** Reminders per run across all streaks. */
		maxRemindersPerTurn: number;
	};
}

export const DEFAULT_CONFIG: GlmConfig = {
	providers: [...DEFAULT_PROVIDERS],
	baseUrlHosts: [...DEFAULT_BASE_URL_HOSTS],
	guard: { enabled: true },
	continue: { enabled: true, maxPerTurn: 3, minRoomTokens: 8_192 },
	microcompact: {
		enabled: true,
		pressureRatio: 0.85,
		keepGroups: 5,
		minSavingsTokens: 256,
		compactableTools: [...DEFAULT_COMPACTABLE_TOOLS],
	},
	doomLoop: { enabled: true, threshold: 3, maxRemindersPerTurn: 3 },
};

export interface LoadConfigOptions {
	agentDir: string;
	/** Overridable for tests; defaults to reading the file, undefined when missing. */
	read?: (path: string) => string | undefined;
}

export function configPath(agentDir: string): string {
	return join(agentDir, CONFIG_FILE_NAME);
}

export function loadConfig(options: LoadConfigOptions): GlmConfig {
	const read = options.read ?? ((path: string) => {
		try {
			return readFileSync(path, "utf8");
		} catch {
			return undefined;
		}
	});
	const raw = read(configPath(options.agentDir));
	if (raw === undefined) return structuredClone(DEFAULT_CONFIG);
	try {
		return mergeConfig(DEFAULT_CONFIG, JSON.parse(raw));
	} catch {
		return structuredClone(DEFAULT_CONFIG);
	}
}

type Section = Record<string, unknown>;

function isRecord(value: unknown): value is Section {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bool(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

/** Positive finite number; integers when the default is an integer. */
function number(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
	return Number.isInteger(fallback) ? Math.floor(value) : value;
}

function ratio(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) return fallback;
	return value;
}

/** A trimmed list of non-empty strings; an empty array means none, a non-array means the default. */
function stringList(value: unknown, fallback: string[]): string[] {
	if (!Array.isArray(value)) return [...fallback];
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

function section<T extends Section>(base: T, patch: unknown, apply: (patch: Section) => Partial<T>): T {
	if (!isRecord(patch)) return { ...base };
	return { ...base, ...apply(patch) };
}

/** Merge a parsed `glm.json` over the defaults; unknown keys and invalid values are ignored. */
export function mergeConfig(base: GlmConfig, patch: unknown): GlmConfig {
	if (!isRecord(patch)) return structuredClone(base);
	const p = patch;
	return {
		providers: p.providers === undefined ? [...base.providers] : stringList(p.providers, base.providers),
		baseUrlHosts: p.baseUrlHosts === undefined ? [...base.baseUrlHosts] : stringList(p.baseUrlHosts, base.baseUrlHosts),
		guard: section(base.guard, p.guard, (s) => ({ enabled: bool(s.enabled, base.guard.enabled) })),
		continue: section(base.continue, p.continue, (s) => ({
			enabled: bool(s.enabled, base.continue.enabled),
			maxPerTurn: number(s.maxPerTurn, base.continue.maxPerTurn),
			minRoomTokens: number(s.minRoomTokens, base.continue.minRoomTokens),
		})),
		microcompact: section(base.microcompact, p.microcompact, (s) => ({
			enabled: bool(s.enabled, base.microcompact.enabled),
			pressureRatio: ratio(s.pressureRatio, base.microcompact.pressureRatio),
			keepGroups: number(s.keepGroups, base.microcompact.keepGroups),
			minSavingsTokens: number(s.minSavingsTokens, base.microcompact.minSavingsTokens),
			compactableTools: s.compactableTools === undefined ? [...base.microcompact.compactableTools] : stringList(s.compactableTools, base.microcompact.compactableTools),
		})),
		doomLoop: section(base.doomLoop, p.doomLoop, (s) => ({
			enabled: bool(s.enabled, base.doomLoop.enabled),
			threshold: number(s.threshold, base.doomLoop.threshold),
			maxRemindersPerTurn: number(s.maxRemindersPerTurn, base.doomLoop.maxRemindersPerTurn),
		})),
	};
}
