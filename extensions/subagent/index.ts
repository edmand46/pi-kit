/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 *
 * Vendored from pi 1.8's examples/extensions/subagent/index.ts (MIT). pi-kit
 * patches: agents may `require: spec`, and then run only against a plan file
 * whose frontmatter says `status: approved`; `thinking:` in an agent's
 * frontmatter sets the child's thinking level; children get `--no-mcp` unless
 * their tools name an MCP tool; a child's usage is recorded in the parent with
 * `pi.appendUsage`; a subagent cannot spawn subagents (PIKIT_SUBAGENT).
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionToolContext,
	type Theme,
	formatReadLineRange,
	getAgentDir,
	getMarkdownTheme,
	type JsonAgentSessionEvent,
	parseFrontmatter,
	truncateHead,
	type UsageRecord,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, Markdown, Spacer, Text, visibleWidth } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { type AgentConfig, type AgentScope, type AgentSource, discoverAgents } from "./agents.ts";
import { applyEvent, createRunningResult, emptyUsage, launchPiped, type OnChildUpdate, type ProcessOutcome, type SingleResult, type UsageStats } from "./child.ts";
import { taskRowOf, taskTitles } from "./task.ts";
import { ACTIVITY_WIDTH, BAR_WIDTH, costText, cut, durationText, elapsedText, isFailed, overall, overallCells, type Row, rowsOf, TITLE_WIDTH } from "./view.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;
const PER_TASK_OUTPUT_CAP = 50 * 1024;
const TRUNCATION_NOTICE_RESERVE = 256;
function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const lineRange = formatReadLineRange(args.offset, args.limit);
			let text = themeFg("accent", filePath);
			if (lineRange) {
				text += themeFg("warning", lineRange);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

/** One child's outcome and live progress, as the renderer reads it. */
export type { SingleResult } from "./child.ts";

type ChildStatus = SingleResult["status"];

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	results: SingleResult[];
	isError: boolean;
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function getFailureEvidence(result: SingleResult): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};

	add("Error", result.errorMessage);
	add("Signal", result.terminationSignal);
	add("stderr", result.stderr);
	add("Assistant output", getFinalOutput(result.messages));
	return evidence.join("\n\n") || "(no output)";
}

function getFailureSummary(result: SingleResult): string {
	return (
		result.errorMessage?.trim() ||
		(result.terminationSignal ? `Terminated by signal ${result.terminationSignal}` : "") ||
		result.stderr.trim() ||
		getFinalOutput(result.messages) ||
		"(no output)"
	);
}

function getResultOutput(result: SingleResult): string {
	return isFailed(result) ? getFailureEvidence(result) : getFinalOutput(result.messages) || "(no output)";
}

function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

function truncateModelOutput(output: string): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;

	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
	});
	const omittedBytes = initial.totalBytes - body.outputBytes;
	const notice = `[Output truncated: ${omittedBytes} bytes omitted. Full output preserved in tool details.]`;
	return body.content ? `${body.content}\n\n${notice}` : notice;
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; id?: string; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", id: part.id, name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	// pi-kit: an explicit command for the child, for hosts where argv[1] is not pi's entry (test runners).
	const override = process.env.PIKIT_PI;
	if (override) return { command: override, args };
	const currentScript = process.argv[1];
	// Bun-compiled binaries report their embedded entry as argv[1]: "/$bunfs/root/..." on
	// POSIX and "B:/~BUN/root/..." on Windows. fs.existsSync() resolves these inside Bun.
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

interface ResolvedAgent {
	agent?: AgentConfig;
	available: AgentConfig[];
	cwd: string;
}

function resolveAgent(defaultCwd: string, scope: AgentScope, name: string, cwd?: string): ResolvedAgent {
	const effectiveCwd = path.resolve(defaultCwd, cwd ?? ".");
	const discovery = discoverAgents(effectiveCwd, scope);
	return {
		agent: discovery.agents.find((candidate) => candidate.name === name),
		available: discovery.agents,
		cwd: effectiveCwd,
	};
}

/** pi's JSON-mode invocation of a child: headless, no session, the agent's model, thinking level and tools. */
export function buildPiArgs(agent: Pick<AgentConfig, "model" | "thinking" | "tools">, dispatch: DispatchDefaults): string[] {
	const args = ["--mode", "json", "-p", "--no-session"];
	const model = agent.model ?? dispatch.model;
	if (model) args.push("--model", model);
	const thinking = agent.model ? agent.thinking : (agent.thinking ?? dispatch.thinkingLevel);
	if (thinking) args.push("--thinking", thinking);
	if (agent.tools && agent.tools.length > 0) {
		args.push("--tools", agent.tools.join(","));
		if (!agent.tools.some((tool) => tool.startsWith("mcp__"))) args.push("--no-mcp");
	}
	return args;
}

/** The `status` of a plan file's frontmatter, or the reason it cannot serve as a spec. */
export function readSpecStatus(specPath: string): { ok: true; status: string } | { ok: false; error: string } {
	let content: string;
	try {
		content = fs.readFileSync(specPath, "utf-8");
	} catch {
		return { ok: false, error: `Spec not found: ${specPath}` };
	}
	const { frontmatter } = parseFrontmatter<Record<string, unknown>>(content);
	const status = frontmatter.status;
	if (typeof status !== "string") {
		return { ok: false, error: `Spec ${specPath} has no status in its frontmatter; a plan is run only with status: approved.` };
	}
	if (status !== "approved") {
		return {
			ok: false,
			error: `Spec ${specPath} is ${status}, not approved. Finish the grilling round, or set status: approved in its frontmatter, before delegating.`,
		};
	}
	return { ok: true, status };
}

/** Agents that implement a plan run only against an approved spec; every other agent runs as asked. */
export function specGate(agent: Pick<AgentConfig, "name" | "requires">, spec: string | undefined, cwd: string): string | undefined {
	if (!agent.requires.includes("spec")) return undefined;
	if (!spec) {
		return `Agent "${agent.name}" implements a written spec: pass the plan file as spec. Write it first (.pikit/plans/<name>.md, status: approved) — the grilling skill does this.`;
	}
	const check = readSpecStatus(path.resolve(cwd, spec));
	return check.ok ? undefined : check.error;
}

const TASK_REF = /^Task\s+(\d+)$/;

/** The body of a section: from the end of its heading (`match` in `raw`) up to the next heading, trimmed. */
function sectionBody(raw: string, match: RegExpExecArray, nextHeading: RegExp): string {
	const rest = raw.slice(match.index + match[0].length);
	const next = nextHeading.exec(rest);
	return (next ? rest.slice(0, next.index) : rest).trim();
}

/** `undefined` when `task` is not a `Task N` reference; the expanded task text otherwise. Throws when the plan has no such section. */
export function expandPlanTask(spec: string | undefined, task: string, cwd: string): string | undefined {
	if (!spec) return undefined;
	const ref = TASK_REF.exec(task.trim());
	if (!ref) return undefined;
	const abs = path.resolve(cwd, spec);
	let plan: string;
	try {
		plan = fs.readFileSync(abs, "utf-8");
	} catch {
		throw new Error(`Spec not found: ${abs}`);
	}
	const n = Number.parseInt(ref[1], 10);
	// The separators the grilling writes after the number: em dash, en dash, hyphen, colon (the hyphen last, or it reads as a range).
	const heading = new RegExp(`^###[ \\t]+Task[ \\t]+${n}(?:[ \\t]*[—–:-][ \\t]*(.*))?[ \\t]*$`, "m").exec(plan);
	if (!heading) throw new Error(`the plan ${abs} has no \`### Task ${n}\` section`);
	const name = (heading[1] ?? "").trim() || "from the plan";
	const text = [`Task ${n} — ${name}`, "", sectionBody(plan, heading, /^#{1,3}\s/m)];
	const context = /^##\s+Context\b/im.exec(plan);
	if (context) text.push("", "Context (from the plan):", sectionBody(plan, context, /^##\s/m));
	return text.join("\n");
}

/** The task as the child reads it and the row titles it: a `Task N` reference expanded from the plan, anything else as given — never a throw. */
export function expandedTask(spec: string | undefined, task: string, cwd: string): string {
	try {
		return expandPlanTask(spec, task, cwd) ?? task;
	} catch {
		return task;
	}
}

/** Why a `Task N` reference cannot be expanded from the plan at `spec`: `undefined` when it can, or is no reference. */
function planTaskError(spec: string | undefined, task: string | undefined, cwd: string): string | undefined {
	if (!task) return undefined;
	try {
		expandPlanTask(spec, task, cwd);
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** One usage record per child model, in the shape `pi.appendUsage` takes. */
export function usageRecords(messages: Message[], note: string): UsageRecord[] {
	const records = new Map<string, UsageRecord>();
	for (const message of messages) {
		if (message.role !== "assistant" || !message.usage) continue;
		const key = `${message.provider}/${message.model}`;
		const record = records.get(key) ?? {
			kind: "subagent",
			provider: message.provider,
			model: message.model,
			note,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const u = message.usage;
		record.usage.input += u.input;
		record.usage.output += u.output;
		record.usage.cacheRead += u.cacheRead;
		record.usage.cacheWrite += u.cacheWrite;
		record.usage.totalTokens += u.totalTokens;
		record.usage.cost.input += u.cost.input;
		record.usage.cost.output += u.cost.output;
		record.usage.cost.cacheRead += u.cost.cacheRead;
		record.usage.cost.cacheWrite += u.cost.cacheWrite;
		record.usage.cost.total += u.cost.total;
		records.set(key, record);
	}
	return [...records.values()];
}

function createUnstartedResult(
	agent: string,
	task: string,
	step: number | undefined,
	status: "aborted" | "failed",
	errorMessage?: string,
	spec?: string,
): SingleResult {
	const result = createRunningResult(agent, task, { step, spec, taskRow: taskRowOf(task) });
	result.status = status;
	result.errorMessage = errorMessage;
	result.endedAt = Date.now();
	return result;
}

/**
 * One child: the agent resolved, the prompt file written, the task appended, then
 * a launch: a piped `pi`.
 * `onUpdate` hears every event of the stream; `onDone` the settled result.
 */
async function runSingleAgent(
	dispatchDefaults: DispatchDefaults,
	resolvedAgent: ResolvedAgent,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	options: { spec?: string; onDone?: (result: SingleResult) => void } = {},
): Promise<SingleResult> {
	if (signal?.aborted) {
		return createUnstartedResult(agentName, task, step, "aborted", "Subagent was aborted before starting", options.spec);
	}

	const effectiveCwd = resolvedAgent.cwd;
	const agent = resolvedAgent.agent;
	if (!agent) {
		const available = resolvedAgent.available.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
		return createUnstartedResult(
			agentName,
			task,
			step,
			"failed",
			`Unknown agent: "${agentName}". Available agents: ${available}.`,
			options.spec,
		);
	}

	const args = buildPiArgs(agent, dispatchDefaults);
	const model = agent.model ?? dispatchDefaults.model;
	// A `Task N` reference to a plan's section arrives expanded — for the child's prompt and for the
	// row's title alike (`Task 1 — Add the reviewer…`, not `Task 1`). The gate has already rejected a
	// reference the plan lacks; a plan changed since keeps the reference as the title, not a failure.
	const taskText = expandedTask(options.spec, task, effectiveCwd);

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	const currentResult = createRunningResult(agentName, taskText, {
		agentSource: agent.source,
		model,
		thinking: agent.model ? agent.thinking : (agent.thinking ?? dispatchDefaults.thinkingLevel),
		step,
		spec: options.spec,
		taskRow: taskRowOf(task) ?? taskRowOf(taskText),
	});

	const report: OnChildUpdate = (child) => {
		onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(child.messages) || child.lastCall?.summary || "(running...)" }],
			details: makeDetails([child]),
		});
	};

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		if (signal?.aborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage = "Subagent was aborted before starting";
			currentResult.endedAt = Date.now();
			return currentResult;
		}

		args.push(options.spec ? `Spec: ${path.resolve(effectiveCwd, options.spec)}\n\nTask: ${taskText}` : `Task: ${taskText}`);
		report(currentResult);

		const invocation = getPiInvocation(args);
		const launch = launchPiped(currentResult, invocation, effectiveCwd, signal, report);
		const outcome = (await launch.outcome) ?? { code: null, signal: null };
		const wasAborted = launch.aborted();

		currentResult.exitCode = outcome.code;
		currentResult.terminationSignal = outcome.signal ?? undefined;
		currentResult.endedAt = Date.now();

		if (wasAborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage ||= "Subagent was aborted";
		} else if (outcome.spawnError) {
			currentResult.status = "failed";
			currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
		} else if (outcome.signal) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
		} else if (outcome.code !== 0) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent exited with code ${outcome.code}`;
		} else if (currentResult.stopReason === "aborted") {
			currentResult.status = "aborted";
		} else if (currentResult.stopReason === "error") {
			currentResult.status = "failed";
		} else {
			currentResult.status = "completed";
		}
		options.onDone?.(currentResult);
		return currentResult;
	} finally {
		if (tmpPromptPath) {
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		}
		if (tmpPromptDir) {
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
		}
	}
}

const SpecParam = Type.Optional(
	Type.String({
		description:
			"Plan file the task implements (.pikit/plans/<name>.md with status: approved). Required for agents whose definition says requires: spec; ignored otherwise.",
	}),
);

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	spec: SpecParam,
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	spec: SpecParam,
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	spec: SpecParam,
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

/**
 * The delegation itself; `execute` wraps it to keep the footer's status line in step.
 */
async function executeDelegation(
	params: Static<typeof SubagentParams>,
	signal: AbortSignal | undefined,
	rawOnUpdate: ((partial: AgentToolResult<SubagentDetails>) => void) | undefined,
	ctx: ExtensionToolContext,
	pi: ExtensionAPI,
): Promise<AgentToolResult<SubagentDetails>> {
	const startedAt = Date.now();
	// The footer's status line while the children work: `subagent 2/4 done · 2 running`.
	let lastStatus = "";
	const onUpdate: typeof rawOnUpdate = (partial) => {
		rawOnUpdate?.(partial);
		if (!ctx.hasUI) return;
		const share = overall(partial.details?.results ?? [], startedAt, Date.now());
		const text = share.total ? `${share.done}/${share.total} done${share.running ? ` · ${share.running} running` : ""}${share.failed ? ` · ${share.failed} failed` : ""}` : "";
		if (text !== lastStatus) {
			lastStatus = text;
			ctx.ui.setStatus("subagent", text || undefined);
		}
	};
	if (process.env.PIKIT_SUBAGENT) {
			return {
				content: [{ type: "text", text: "Subagents do not spawn subagents. Finish the task yourself and report what is missing in Notes." }],
				details: { mode: "single", results: [], isError: true },
			};
		}
		const recordChild = (result: SingleResult): void => {
			for (const record of usageRecords(result.messages, result.agent)) pi.appendUsage(record);
		};
		const agentScope = (params.agentScope ?? "user") as AgentScope;
		const dispatchDefaults: DispatchDefaults = {
			model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			thinkingLevel: ctx.thinkingLevel,
		};
		const discovery = discoverAgents(ctx.cwd, agentScope);
		const agents = discovery.agents;
		const confirmProjectAgents = params.confirmProjectAgents ?? true;

		const hasChain = (params.chain?.length ?? 0) > 0;
		const hasTasks = (params.tasks?.length ?? 0) > 0;
		const hasSingle = Boolean(params.agent && params.task);
		const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

		const makeDetails =
			(mode: "single" | "parallel" | "chain", forceError = false) =>
			(results: SingleResult[]): SubagentDetails => ({ mode, results, isError: forceError || results.some(isFailed) });

		if (modeCount !== 1) {
			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [
					{
						type: "text",
						text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
					},
				],
				details: makeDetails("single", true)([]),
			};
		}

		const resolvedChain = (params.chain ?? []).map((step) =>
			resolveAgent(ctx.cwd, agentScope, step.agent, step.cwd),
		);
		const resolvedTasks = (params.tasks ?? []).map((task) =>
			resolveAgent(ctx.cwd, agentScope, task.agent, task.cwd),
		);
		const resolvedSingle = params.agent ? resolveAgent(ctx.cwd, agentScope, params.agent, params.cwd) : undefined;

		// Agents that implement a plan run only against an approved spec; a `Task N` reference must name a section of it.
		// Both fail the whole call before any child is spawned; unknown agents are reported by runSingleAgent.
		const gated: Array<[ResolvedAgent, string | undefined, string | undefined]> = hasChain
			? resolvedChain.map((resolved, i) => [resolved, params.chain?.[i]?.spec, params.chain?.[i]?.task])
			: hasTasks
				? resolvedTasks.map((resolved, i) => [resolved, params.tasks?.[i]?.spec, params.tasks?.[i]?.task])
				: resolvedSingle
					? [[resolvedSingle, params.spec, params.task]]
					: [];
		for (const [resolved, spec, task] of gated) {
			const error = resolved.agent ? specGate(resolved.agent, spec, resolved.cwd) ?? planTaskError(spec, task, resolved.cwd) : undefined;
			if (error) {
				return { content: [{ type: "text", text: error }], details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single", true)([]) };
			}
		}

		if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
			let selectedAgents: ResolvedAgent[] = [];
			if (hasChain) selectedAgents = resolvedChain;
			else if (hasTasks) selectedAgents = resolvedTasks;
			else if (resolvedSingle) selectedAgents = [resolvedSingle];
			const projectAgentsByPath = new Map<string, AgentConfig>();
			for (const resolved of selectedAgents) {
				if (resolved.agent?.source === "project") {
					projectAgentsByPath.set(resolved.agent.filePath, resolved.agent);
				}
			}

			const trustedProjectAgentsDir =
				ctx.isProjectTrusted() && discovery.projectAgentsDir
					? fs.realpathSync(discovery.projectAgentsDir)
					: undefined;
			const projectAgentsRequested = Array.from(projectAgentsByPath.values()).filter(
				(agent) =>
					!trustedProjectAgentsDir || fs.realpathSync(path.dirname(agent.filePath)) !== trustedProjectAgentsDir,
			);
			if (projectAgentsRequested.length > 0) {
				const sources = projectAgentsRequested.map((agent) => `- ${agent.name}: ${agent.filePath}`).join("\n");
				const ok = await ctx.ui.confirm(
					"Run project-local agents?",
					`Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
				);
				if (!ok) {
					return {
						content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
						details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
					};
				}
			}
		}

		if (params.chain && params.chain.length > 0) {
			const results: SingleResult[] = [];
			let previousOutput = "";

			for (let i = 0; i < params.chain.length; i++) {
				const step = params.chain[i];
				const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

				// Create update callback that includes all previous results
				const chainUpdate: OnUpdateCallback | undefined = onUpdate
					? (partial) => {
							// Combine completed results with current streaming result
							const currentResult = partial.details?.results[0];
							if (currentResult) {
								const allResults = [...results, currentResult];
								onUpdate({
									content: partial.content,
									details: makeDetails("chain")(allResults),
								});
							}
						}
					: undefined;

				const result = await runSingleAgent(
					dispatchDefaults,
					resolvedChain[i],
					step.agent,
					taskWithContext,
					i + 1,
					signal,
					chainUpdate,
					makeDetails("chain"),
					{ spec: step.spec, onDone: recordChild },
				);
				results.push(result);

				const isError = isFailed(result);
				if (isError) {
					const errorMsg = getResultOutput(result);
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}`),
							},
						],
						details: makeDetails("chain")(results),
					};
				}
				previousOutput = getFinalOutput(result.messages);
			}
			return {
				content: [
					{
						type: "text",
						text: truncateModelOutput(getFinalOutput(results[results.length - 1].messages) || "(no output)"),
					},
				],
				details: makeDetails("chain")(results),
			};
		}

		if (params.tasks && params.tasks.length > 0) {
			if (params.tasks.length > MAX_PARALLEL_TASKS)
				return {
					content: [
						{
							type: "text",
							text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
						},
					],
					details: makeDetails("parallel", true)([]),
				};

			// Track all results for streaming updates
			const allResults: SingleResult[] = new Array(params.tasks.length);

			// Initialize placeholder results
			for (let i = 0; i < params.tasks.length; i++) {
				allResults[i] = createRunningResult(params.tasks[i].agent, params.tasks[i].task, { spec: params.tasks[i].spec });
				allResults[i].status = "pending";
				allResults[i].startedAt = undefined;
			}

			const emitParallelUpdate = () => {
				if (onUpdate) {
					const running = allResults.filter((result) => result.status === "running").length;
					const pending = allResults.filter((result) => result.status === "pending").length;
					const done = allResults.length - running - pending;
					onUpdate({
						content: [
							{
								type: "text",
								text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
							},
						],
						details: makeDetails("parallel")([...allResults]),
					});
				}
			};

			const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index) => {
				const result = await runSingleAgent(
					dispatchDefaults,
					resolvedTasks[index],
					t.agent,
					t.task,
					undefined,
					signal,
					// Per-task update callback
					(partial) => {
						if (partial.details?.results[0]) {
							allResults[index] = partial.details.results[0];
							emitParallelUpdate();
						}
					},
					makeDetails("parallel"),
					{ spec: t.spec, onDone: recordChild },
				);
				allResults[index] = result;
				emitParallelUpdate();
				return result;
			});

			const successCount = results.filter((r) => !isFailed(r)).length;
			const summaries = results.map((r) => {
				const output = truncateParallelOutput(getResultOutput(r));
				const status =
					isFailed(r) && r.stopReason && r.stopReason !== "end"
						? `${r.status} (${r.stopReason})`
						: r.status;
				return `### [${r.agent}] ${status}\n\n${output}`;
			});
			return {
				content: [
					{
						type: "text",
						text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
					},
				],
				details: makeDetails("parallel")(results),
			};
		}

		if (params.agent && params.task && resolvedSingle) {
			const result = await runSingleAgent(
				dispatchDefaults,
				resolvedSingle,
				params.agent,
				params.task,
				undefined,
				signal,
				onUpdate,
				makeDetails("single"),
				{ spec: params.spec, onDone: recordChild },
			);
			const isError = isFailed(result);
			if (isError) {
				const errorMsg = getResultOutput(result);
				return {
					content: [
						{
							type: "text",
							text: truncateModelOutput(`Agent ${result.stopReason || result.status}: ${errorMsg}`),
						},
					],
					details: makeDetails("single")([result]),
				};
			}
			return {
				content: [
					{
						type: "text",
						text: truncateModelOutput(getFinalOutput(result.messages) || "(no output)"),
					},
				],
				details: makeDetails("single")([result]),
			};
		}

		const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
		return {
			content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
			details: makeDetails("single", true)([]),
		};
}

/**
 * A child still marked running or pending when the call ends was aborted along with it. Applied to the
 * final result only: the partials along the way must keep saying `running`, or the live view draws
 * every child as failed.
 */
export function settleResult(result: AgentToolResult<SubagentDetails>): AgentToolResult<SubagentDetails> {
	const details = result.details;
	if (!details) return result;
	const results = details.results.map((child) =>
		child.status === "running" || child.status === "pending"
			? { ...child, status: "aborted" as const, errorMessage: child.errorMessage ?? "Subagent was aborted", endedAt: child.endedAt ?? Date.now() }
			: child,
	);
	if (results.every((child, i) => child === details.results[i])) return result;
	return { ...result, details: { ...details, results, isError: details.isError || results.some(isFailed) } };
}

/** The call before any result: the mode, the scope and the tasks. */
function callHeader(args: Static<typeof SubagentParams>, theme: Theme): Text {
	const scope = (args.agentScope ?? "user") as AgentScope;
	if (args.chain && args.chain.length > 0) {
		let text =
			theme.fg("toolTitle", theme.bold("subagent ")) +
			theme.fg("accent", `chain (${args.chain.length} steps)`) +
			theme.fg("muted", ` [${scope}]`);
		// Clean up {previous} placeholder for display; siblings that share a first line read apart, as in `tasks`.
		const titles = taskTitles(args.chain.map((step) => step.task.replace(/\{previous\}/g, "").trim()));
		for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
			const step = args.chain[i];
			const preview = titles[i].length > 40 ? `${titles[i].slice(0, 40)}...` : titles[i];
			text +=
				"\n  " +
				theme.fg("muted", `${i + 1}.`) +
				" " +
				theme.fg("accent", step.agent) +
				theme.fg("dim", ` ${preview}`);
		}
		if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
		return new Text(text, 0, 0);
	}
	if (args.tasks && args.tasks.length > 0) {
		let text =
			theme.fg("toolTitle", theme.bold("subagent ")) +
			theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
			theme.fg("muted", ` [${scope}]`);
		const titles = taskTitles(args.tasks.map((t) => t.task));
		for (const [i, t] of args.tasks.slice(0, 3).entries()) {
			const preview = titles[i].length > 40 ? `${titles[i].slice(0, 40)}...` : titles[i];
			text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
		}
		if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
		return new Text(text, 0, 0);
	}
	const agentName = args.agent || "...";
	const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
	let text =
		theme.fg("toolTitle", theme.bold("subagent ")) +
		theme.fg("accent", agentName) +
		theme.fg("muted", ` [${scope}]`);
	text += `\n  ${theme.fg("dim", preview)}`;
	return new Text(text, 0, 0);
}

/** What the row keeps between renders: whether a result has arrived, and the live view's tick while it is partial. */
interface RowState {
	hasResult?: boolean;
	timer?: ReturnType<typeof setInterval>;
}
/** The slice of pi's render context the row uses. */
interface RowRenderContext {
	state: RowState;
	isPartial: boolean;
	invalidate: () => void;
}
function rowState(context: RowRenderContext): RowState {
	if (!context.state) context.state = {};
	return context.state;
}

/**
 * The result: the live view while the children work (a bar per child under the overall share),
 * then the report, with the rows kept as a summary. Called on every render of the row.
 */
function resultView(result: AgentToolResult<SubagentDetails>, expanded: boolean, theme: Theme, context: RowRenderContext): Component {
	// While the children work the view ticks once a second, so the running block moves and the times keep;
	// any settled render stops it — the report, or the bare error text of an aborted call, which has no details.
	const state = rowState(context);
	if (context.isPartial) {
		if (!state.timer) {
			state.timer = setInterval(() => context.invalidate(), 1000);
			state.timer.unref?.();
		}
	} else if (state.timer) {
		clearInterval(state.timer);
		state.timer = undefined;
	}
	const details = result.details as SubagentDetails | undefined;
	if (!details || details.results.length === 0) {
		const text = result.content[0];
		return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
	}

	// A bar per child: full once settled, a block running along it while it works, empty while it waits.
	type ThemeColor = Parameters<typeof theme.fg>[0];
	// The bar as a thin rule: filled cells in the row's color, empty ones as a dim track.
	const barText = (cells: string, color: string): string =>
		cells.match(/[#>]+|\.+/g)?.map((run) => (run[0] === "." ? theme.fg("dim", "─".repeat(run.length)) : theme.fg(color as ThemeColor, "━".repeat(run.length)))).join("") ?? "";
	const factsOf = (row: Row): string => `${elapsedText(row.elapsedMs)}${row.calls ? ` · ${row.calls} calls` : ""}${row.cost ? ` · ${costText(row.cost)}` : ""}`;
	// A row, bar · icon · agent (8) · title · activity · facts, sized on its own: the title takes what
	// its activity leaves, and the facts follow at once — no shared columns, so a short "done" beside
	// a long command leaves no hole; the title keeps at least TITLE_MIN, the activity goes first.
	const TITLE_MIN = 12;
	const rowLine = (row: Row, width: number): string => {
		const room = width - BAR_WIDTH - 2 - 8 - 1 - factsOf(row).length - 4;
		let activityW = Math.min(ACTIVITY_WIDTH, visibleWidth(row.activity), Math.max(0, room - TITLE_MIN - 2));
		if (activityW < 4) activityW = 0;
		const titleW = Math.max(0, Math.min(TITLE_WIDTH, room - activityW - 2));
		const activity = activityW > 0 ? `  ${theme.fg("dim", cut(row.activity, activityW))}` : "";
		return (
			`${barText(row.cells, row.color)} ${theme.fg(row.color as ThemeColor, row.icon)} ${theme.fg("toolTitle", theme.bold(row.agent.padEnd(8)))} ${cut(row.title, titleW)}${activity} ` +
			theme.fg("dim", `· ${factsOf(row)}`)
		);
	};
	const lines = (results: SingleResult[], now: number, width: number): string[] => rowsOf(results, now).map((row) => rowLine(row, width));
	const live = (now: number, width: number): string[] => {
		const share = overall(details.results, undefined, now);
		// The overall bar sits in the header, so the view is a line and one row per child.
		const head =
			theme.fg("toolTitle", theme.bold("subagent ")) +
			theme.fg("accent", details.mode) +
			" " +
			barText(overallCells(share), share.failed ? "warning" : share.running ? "accent" : "success") +
			theme.fg("muted", ` ${Math.round(share.fraction * 100)}% · ${share.done}/${share.total} done${share.running ? ` · ${share.running} running` : ""}${share.failed ? ` · ${share.failed} failed` : ""} · ${elapsedText(share.elapsedMs)}`);
		return [head, ...lines(details.results, now, width)];
	};
	if (context.isPartial) return { render: (width: number) => live(Date.now(), width), invalidate: () => {} };
	// Settled: the rows stay as a summary above each child's report.
	const summaryRows: Component | null =
		details.results.length > 1 ? { render: (width: number) => lines(details.results, Date.now(), width), invalidate: () => {} } : null;

	const mdTheme = getMarkdownTheme();

	/** A tool call of the report: what it targets; how it went and how long once its call is known. */
	const callLine = (item: Extract<DisplayItem, { type: "toolCall" }>, r: SingleResult): string => {
		const call = item.id ? r.calls.find((candidate) => candidate.toolCallId === item.id) : undefined;
		const text = formatToolCall(item.name, item.args, theme.fg.bind(theme));
		if (!call || call.status === "running") return theme.fg("muted", "→ ") + text;
		const mark = call.status === "error" ? theme.fg("error", "✗ ") : "";
		const time = call.durationMs === undefined ? "" : theme.fg("dim", ` · ${durationText(call.durationMs)}`);
		return `${theme.fg("muted", "→ ")}${mark}${text}${time}`;
	};

	const renderDisplayItems = (items: DisplayItem[], r: SingleResult, limit?: number) => {
		const toShow = limit ? items.slice(-limit) : items;
		const skipped = limit && items.length > limit ? items.length - limit : 0;
		let text = "";
		if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
		for (const item of toShow) {
			if (item.type === "text") {
				const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
				text += `${theme.fg("toolOutput", preview)}\n`;
			} else {
				text += `${callLine(item, r)}\n`;
			}
		}
		return text.trimEnd();
	};

	const resultIcon = (child: SingleResult): string => {
		if (child.status === "pending" || child.status === "running") {
			return theme.fg("warning", "⏳");
		}
		if (isFailed(child)) return theme.fg("error", "✗");
		return theme.fg("success", "✓");
	};

	if (details.mode === "single" && details.results.length === 1) {
		const r = details.results[0];
		const isError = isFailed(r);
		const isRunning = r.status === "pending" || r.status === "running";
		const icon = resultIcon(r);
		const displayItems = getDisplayItems(r.messages);
		const finalOutput = getFinalOutput(r.messages);

		if (expanded) {
			const container = new Container();
			let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
			if (isRunning) header += ` ${theme.fg("warning", `[${r.status}]`)}${r.lastCall?.summary ? theme.fg("dim", ` ${r.lastCall.summary}`) : ""}`;
			else if (isError) header += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
			container.addChild(new Text(header, 0, 0));
			if (isError && r.errorMessage)
				container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
			if (r.terminationSignal)
				container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
			if (r.stderr.trim()) container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
			container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
			if (displayItems.length === 0 && !finalOutput) {
				container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
			} else {
				for (const item of displayItems) {
					if (item.type === "toolCall") container.addChild(new Text(callLine(item, r), 0, 0));
				}
				if (finalOutput) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
				}
			}
			const usageStr = formatUsageStats(r.usage, r.model);
			if (usageStr) {
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
			}
			return container;
		}

		let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
		if (isRunning) text += ` ${theme.fg("warning", `[${r.status}]`)}${r.lastCall?.summary ? theme.fg("dim", ` ${r.lastCall.summary}`) : ""}`;
		else if (isError) text += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
		if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
		else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
		else {
			text += `\n${renderDisplayItems(displayItems, r, COLLAPSED_ITEM_COUNT)}`;
			if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
		}
		const usageStr = formatUsageStats(r.usage, r.model);
		if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
		return new Text(text, 0, 0);
	}

	const aggregateUsage = (results: SingleResult[]): UsageStats => {
		const total: UsageStats = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			contextTokens: 0,
			turns: 0,
		};
		for (const result of results) {
			total.input += result.usage.input;
			total.output += result.usage.output;
			total.cacheRead += result.usage.cacheRead;
			total.cacheWrite += result.usage.cacheWrite;
			total.cost += result.usage.cost;
			total.turns += result.usage.turns;
		}
		return total;
	};

	/** A child's heading in a report: `─── Step 2: worker ✗` in a chain, `─── worker ✗` in parallel; its failed calls counted. */
	const sectionTitle = (r: SingleResult): string => {
		const failedCalls = r.calls.filter((call) => call.status === "error").length;
		const note = failedCalls ? theme.fg("warning", ` · ${failedCalls} call${failedCalls > 1 ? "s" : ""} failed`) : "";
		return `${theme.fg("muted", details.mode === "chain" ? `─── Step ${r.step}: ` : "─── ")}${theme.fg("accent", r.agent)} ${resultIcon(r)}${note}`;
	};

	/** One child's section, expanded: its task, how it failed, its tool calls, its report, its usage. */
	const childSection = (r: SingleResult): Component[] => {
		const section: Component[] = [new Text(sectionTitle(r), 0, 0), new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0)];
		if (isFailed(r) && r.errorMessage) section.push(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
		if (r.terminationSignal) section.push(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
		if (r.stderr.trim()) section.push(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));
		for (const item of getDisplayItems(r.messages)) {
			if (item.type === "toolCall") section.push(new Text(callLine(item, r), 0, 0));
		}
		const finalOutput = getFinalOutput(r.messages);
		if (finalOutput) {
			section.push(new Spacer(1));
			section.push(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
		}
		const usage = formatUsageStats(r.usage, r.model);
		if (usage) section.push(new Text(theme.fg("dim", usage), 0, 0));
		return section;
	};

	/** One child's section, collapsed: its heading and, in a word, how it ended — or its last items. */
	const collapsedSection = (r: SingleResult): string => {
		const displayItems = getDisplayItems(r.messages);
		if (displayItems.length > 0) return `${sectionTitle(r)}\n${renderDisplayItems(displayItems, r, 5)}`;
		const failed = isFailed(r);
		let summary = "(no output)";
		if (r.status === "pending") summary = "(pending...)";
		else if (r.status === "running") summary = r.lastCall?.summary ?? "(running...)";
		else if (failed) summary = getFailureSummary(r);
		return `${sectionTitle(r)}\n${theme.fg(failed ? "error" : "muted", summary)}`;
	};

	/** The total; none while a child is still out. */
	const totalLine = (): string => {
		const out = details.results.some((r) => r.status === "running" || r.status === "pending");
		const usageStr = out ? "" : formatUsageStats(aggregateUsage(details.results));
		return usageStr ? theme.fg("dim", `Total: ${usageStr}`) : "";
	};

	/** The report, expanded: the header, the rows, then a section per child after a gap, then the total. */
	const expandedReport = (head: string): Component => {
		const container = new Container();
		container.addChild(new Text(head, 0, 0));
		if (summaryRows) container.addChild(summaryRows);
		for (const r of details.results) {
			container.addChild(new Spacer(1));
			for (const part of childSection(r)) container.addChild(part);
		}
		const total = totalLine();
		if (total) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(total, 0, 0));
		}
		return container;
	};

	/** The report, collapsed: the header, the rows, a gap, a section per child in a word, the total, then `hint`. */
	const collapsedReport = (head: string, hint: string): Component => {
		const sections = details.results.map(collapsedSection);
		const total = totalLine();
		const tail = `${total ? `\n\n${total}` : ""}${hint}`;
		if (!summaryRows) return new Text([head, ...sections].join("\n\n") + tail, 0, 0);
		const withRows = new Container();
		withRows.addChild(new Text(head, 0, 0));
		withRows.addChild(summaryRows);
		withRows.addChild(new Spacer(1));
		withRows.addChild(new Text(sections.join("\n\n") + tail, 0, 0));
		return withRows;
	};

	if (details.mode === "chain") {
		const successCount = details.results.filter((result) => result.status === "completed").length;
		const hasActive = details.results.some((result) => result.status === "pending" || result.status === "running");
		let icon = theme.fg("error", "✗");
		if (hasActive) icon = theme.fg("warning", "⏳");
		else if (successCount === details.results.length) icon = theme.fg("success", "✓");
		const head = `${icon} ${theme.fg("toolTitle", theme.bold("chain "))}${theme.fg("accent", `${successCount}/${details.results.length} steps`)}`;
		return expanded ? expandedReport(head) : collapsedReport(head, `\n${theme.fg("muted", "(Ctrl+O to expand)")}`);
	}

	if (details.mode === "parallel") {
		const running = details.results.filter((result) => result.status === "running").length;
		const pending = details.results.filter((result) => result.status === "pending").length;
		const successCount = details.results.filter((result) => result.status === "completed").length;
		const failCount = details.results.filter(isFailed).length;
		const isRunning = running > 0 || pending > 0;
		let icon = theme.fg("success", "✓");
		if (isRunning) icon = theme.fg("warning", "⏳");
		else if (failCount > 0) icon = theme.fg("warning", "◐");
		const status = isRunning
			? `${successCount + failCount}/${details.results.length} done, ${running} running, ${pending} pending`
			: `${successCount}/${details.results.length} tasks`;

		const head = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
		// Still running, or collapsed: in a word; expanded and settled: in full.
		if (expanded && !isRunning) return expandedReport(head);
		return collapsedReport(head, expanded ? "" : `\n${theme.fg("muted", "(Ctrl+O to expand)")}`);
	}

	const text = result.content[0];
	return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
}

export default function (pi: ExtensionAPI) {
	// Tool execute results cannot set runtime error state directly, so patch it through the result hook.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as SubagentDetails | undefined;
		if (details?.isError) return { isError: true };
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate to an agent in an isolated context: a separate pi process with its own system prompt, model and tools. Modes: single (agent + task), parallel (tasks array, up to 4 at once), chain (sequential with {previous}).",
			"Agents that implement or review a plan (requires: spec) run only with `spec` pointing at a plan file whose frontmatter says status: approved; the task then implements — or, for reviewer, reviews — one task of that plan. explorer answers factual questions and needs no spec.",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}, over pi-kit's built-ins).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		parameters: SubagentParams,
		// `model-only`: declared to the model, never callable from a `codemode` script. A script that
		// starts agents loses the live view and the report in its output, and a script that ends
		// cancels its calls. The model calls `subagent` directly.
		exposure: "model-only",

		async execute(_toolCallId, params, signal, rawOnUpdate, ctx) {
			try {
				return settleResult(await executeDelegation(params, signal, rawOnUpdate, ctx, pi));
			} finally {
				if (ctx.hasUI) ctx.ui.setStatus("subagent", undefined);
			}
		},

		// One row, drawn in one place. pi renders the call before the result in a pass, so the call shows
		// the header only until a result arrives; the result then draws — the live view while the
		// children work, then the report — on the very pass it arrives. `/export`, which renders the
		// result alone, gets the report too.
		renderCall(args, theme, context) {
			const component = rowState(context).hasResult ? undefined : callHeader(args, theme);
			return { render: (width: number) => component?.render(width) ?? [], invalidate: () => {} };
		},

		renderResult(result, { expanded }, theme, context) {
			const state = rowState(context);
			state.hasResult = true;
			const component = resultView(result as AgentToolResult<SubagentDetails>, expanded, theme, context);
			return { render: (width: number) => component.render(width), invalidate: () => {} };
		},
	});
}