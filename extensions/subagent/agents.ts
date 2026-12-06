/**
 * Agent discovery and configuration.
 *
 * Vendored from pi 1.8's examples/extensions/subagent/agents.ts (MIT). pi-kit
 * patches: agents ship with the extension in ./agents and load as built-ins;
 * frontmatter gains `thinking` (the child's thinking level) and `requires`
 * (what the caller must supply — `spec` for agents that implement a plan);
 * `model: router:flash` or `router:main` names the glm router's model, so
 * glm.json steers the router and the agents from one place.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { loadConfig, type RouterConfig } from "../glm/config.ts";

/** Frontmatter `model` values that follow the glm router instead of naming a model. */
export const ROUTER_MODEL_PREFIX = "router:";

export type AgentScope = "user" | "project" | "both";
export type AgentSource = "builtin" | "user" | "project";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	/** `provider/model-id` of the child; omitted: the dispatching session's model. */
	model?: string;
	/** The child's thinking level; omitted: pi's settings for the model. */
	thinking?: string;
	/** What the caller must supply; `spec` means an approved plan file. */
	requires: string[];
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

/**
 * The model an agent runs on: `router:flash` and `router:main` resolve to the
 * glm router's models (glm.json → router), anything else is a literal
 * `provider/model-id`. An unknown `router:` name means no model, so the child
 * inherits the dispatching session's — never a model id that cannot exist.
 */
export function resolveAgentModel(model: string | undefined, router: Pick<RouterConfig, "main" | "flash">): string | undefined {
	if (model === undefined || !model.startsWith(ROUTER_MODEL_PREFIX)) return model;
	const lane = model.slice(ROUTER_MODEL_PREFIX.length);
	return lane === "flash" ? router.flash : lane === "main" ? router.main : undefined;
}

/** `resolveAgentModel` over a list, in place-free form. */
export function resolveRouterModels<T extends Pick<AgentConfig, "model">>(agents: T[], router: Pick<RouterConfig, "main" | "flash">): T[] {
	return agents.map((agent) => (agent.model?.startsWith(ROUTER_MODEL_PREFIX) ? { ...agent, model: resolveAgentModel(agent.model, router) } : agent));
}

/**
 * Raw agent frontmatter. Values are `unknown` because `parseFrontmatter` runs a
 * real YAML parser, so any scalar or collection can appear here.
 *
 * A type alias rather than an interface: `parseFrontmatter` constrains its
 * parameter to `Record<string, unknown>`, and only an alias picks up the
 * implicit index signature that satisfies it.
 */
type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
	thinking?: unknown;
	requires?: unknown;
};

/**
 * Normalize a frontmatter list value: `a, b` or `[a, b]` both work. Anything
 * else yields undefined rather than throwing: one bad file must not take down
 * every other agent in the directory.
 */
function parseList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const items = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);
	return items.length > 0 ? items : undefined;
}

export function parseAgentFile(content: string, filePath: string, source: AgentSource): AgentConfig | undefined {
	const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content);
	if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") return undefined;
	return {
		name: frontmatter.name,
		description: frontmatter.description,
		tools: parseList(frontmatter.tools),
		model: typeof frontmatter.model === "string" && frontmatter.model.trim() ? frontmatter.model.trim() : undefined,
		thinking: typeof frontmatter.thinking === "string" && frontmatter.thinking.trim() ? frontmatter.thinking.trim() : undefined,
		requires: parseList(frontmatter.requires) ?? [],
		systemPrompt: body,
		source,
		filePath,
	};
}

function loadAgentsFromDir(dir: string, source: AgentSource): AgentConfig[] {
	const agents: AgentConfig[] = [];
	if (!fs.existsSync(dir)) return agents;

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		const agent = parseAgentFile(content, filePath, source);
		if (agent) agents.push(agent);
	}

	return agents;
}

/** The agents pi-kit ships, next to this file. */
export function builtinAgentsDir(): string {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), "agents");
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

/**
 * Built-ins first, then the user's `~/.pi/agent/agents`, then the project's
 * `.pi/agents` (when the scope allows it); a later directory overrides the
 * same name.
 */
export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);

	const agentMap = new Map<string, AgentConfig>();
	for (const agent of loadAgentsFromDir(builtinAgentsDir(), "builtin")) agentMap.set(agent.name, agent);
	if (scope !== "project") {
		for (const agent of loadAgentsFromDir(userDir, "user")) agentMap.set(agent.name, agent);
	}
	if (scope !== "user" && projectAgentsDir) {
		for (const agent of loadAgentsFromDir(projectAgentsDir, "project")) agentMap.set(agent.name, agent);
	}

	const router = loadConfig({ agentDir: getAgentDir() }).router;
	return { agents: resolveRouterModels(Array.from(agentMap.values()), router), projectAgentsDir };
}

export function formatAgentList(agents: AgentConfig[], maxItems: number): { text: string; remaining: number } {
	if (agents.length === 0) return { text: "none", remaining: 0 };
	const listed = agents.slice(0, maxItems);
	const remaining = agents.length - listed.length;
	return {
		text: listed.map((a) => `${a.name} (${a.source}): ${a.description}`).join("; "),
		remaining,
	};
}
