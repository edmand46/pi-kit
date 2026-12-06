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

/** Tools `setup` switches on at session start when they are registered and not active. */
export const DEFAULT_SETUP_TOOLS = ["grep", "find", "ls", "codemode"] as const;

/** Thinking levels the virtual model offers; each is a lane, see `router.ts`. `low` is the cheap lane; the top one is the default. */
export const ROUTER_LANES = ["low", "high"] as const;

export type RouterLane = (typeof ROUTER_LANES)[number];

/** The lane the router starts on and `/glm apply` recommends. */
export const TOP_LANE: RouterLane = ROUTER_LANES[ROUTER_LANES.length - 1];

export type RouterSummaries = "flash" | "main";

// A type alias, not an interface: mergeConfig's `section()` needs the implicit index signature.
export type SetupConfig = {
	/** The whole section; off leaves the session as pi made it. */
	enabled: boolean;
	/** Activated at start when registered and not active; a `--tools` flag on the command line skips this. */
	tools: string[];
	/** Select the router's model at start when neither the settings nor the command line chose one. */
	model: boolean;
	/** Thinking level for a GLM model the settings name none for: `high` under the router and on its flash lane, else the model's top level. */
	thinking: boolean;
	/** Compact at the end of a run past the kit's threshold (room for a full answer), when the settings give the model no compaction override. TUI only. */
	compact: boolean;
	/** Write the recommended settings into `settings.json` at session start, once — only while the file has none of them yet. TUI only; `/glm apply` does the same on demand. */
	persist: boolean;
};

// A type alias, not an interface: mergeConfig's `section()` needs the implicit index signature.
export type RouterConfig = {
	/** Register the virtual model. Its id can only change after a `/reload`. */
	enabled: boolean;
	/** Id of the virtual model, listed under the provider of `main`. */
	id: string;
	/** `provider/model-id` of the model that answers the first request of a turn and the `high` lane. */
	main: string;
	/** `provider/model-id` of the model for the `low` lane, summaries and retries after a transient failure of `main`. */
	flash: string;
	/** Which model writes compaction and branch summaries (pi's `direct` requests). */
	summaries: RouterSummaries;
	/** Thinking level of a summary request. */
	summaryLevel: string;
	/** Finish a turn on `flash` once `main` has made its first successful edit or write. One prompt-cache miss per turn. */
	degradeAfterEdit: boolean;
	/** Context window shown for the virtual model until its first response; pi then uses the model that answered. */
	contextWindow: number;
	/** Output limit shown for the virtual model until its first response. */
	maxTokens: number;
};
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
	router: RouterConfig;
	setup: SetupConfig;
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
	router: {
		enabled: true,
		id: "glm-auto",
		main: `${DEFAULT_PROVIDERS[0]}/glm-5.4`,
		flash: `${DEFAULT_PROVIDERS[0]}/glm-5.3-flash`,
		summaries: "flash",
		summaryLevel: "low",
		degradeAfterEdit: false,
		contextWindow: 1_000_000,
		maxTokens: 131_072,
	},
	setup: { enabled: true, tools: [...DEFAULT_SETUP_TOOLS], model: true, thinking: true, compact: true, persist: true },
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

/** A trimmed non-empty string. */
function text(value: unknown, fallback: string): string {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

/** An id: a trimmed string without a slash. */
function id(value: unknown, fallback: string): string {
	const name = text(value, fallback);
	return name.includes("/") ? fallback : name;
}

/** `provider/model-id`: both parts non-empty. */
function modelRef(value: unknown, fallback: string): string {
	const ref = text(value, fallback);
	const slash = ref.indexOf("/");
	return slash > 0 && slash < ref.length - 1 ? ref : fallback;
}

/** One of a fixed set of thinking levels. */
function level(value: unknown, fallback: string): string {
	return typeof value === "string" && ROUTER_LANES.includes(value as (typeof ROUTER_LANES)[number]) ? value : fallback;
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
		router: section(base.router, p.router, (s) => ({
			enabled: bool(s.enabled, base.router.enabled),
			id: id(s.id, base.router.id),
			main: modelRef(s.main, base.router.main),
			flash: modelRef(s.flash, base.router.flash),
			summaries: s.summaries === "flash" || s.summaries === "main" ? s.summaries : base.router.summaries,
			summaryLevel: level(s.summaryLevel, base.router.summaryLevel),
			degradeAfterEdit: bool(s.degradeAfterEdit, base.router.degradeAfterEdit),
			contextWindow: number(s.contextWindow, base.router.contextWindow),
			maxTokens: number(s.maxTokens, base.router.maxTokens),
		})),
		setup: section(base.setup, p.setup, (s) => ({
			enabled: bool(s.enabled, base.setup.enabled),
			tools: s.tools === undefined ? [...base.setup.tools] : stringList(s.tools, base.setup.tools),
			model: bool(s.model, base.setup.model),
			thinking: bool(s.thinking, base.setup.thinking),
			compact: bool(s.compact, base.setup.compact),
			persist: bool(s.persist, base.setup.persist),
		})),
	};
}
