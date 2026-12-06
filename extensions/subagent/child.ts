/**
 * How one child runs — `pi` spawned directly, its stdout read here — and how
 * its stream updates its result (`applyEvent`), which is what the parent's
 * live view draws.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentSource } from "./agents.ts";
import { summarizeCall } from "./task.ts";

export type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";
export interface CallState {
	/** pi's id of the call: `tool_execution_end` finds its call by it, whoever else is out. */
	toolCallId: string;
	name: string;
	/** The tool's name and the argument that names its target, on one line. */
	summary: string;
	status: "running" | "ok" | "error";
	durationMs?: number;
}
export interface UsageState {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
}

/** The most calls kept per child: the live view needs a few, the report wants them all. */
const MAX_CALLS = 200;

export interface SingleResult {
	agent: string;
	agentSource: AgentSource | "unknown";
	task: string;
	/** The plan row this task implements, when its text names one. */
	taskRow?: number;
	spec?: string;
	status: ChildStatus;
	exitCode: number | null;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	thinking?: string;
	stopReason?: string;
	errorMessage?: string;
	terminationSignal?: NodeJS.Signals;
	step?: number;
	startedAt?: number;
	endedAt?: number;
	/** Recent tool calls, oldest first; the live ones are `running`. */
	calls: CallState[];
	lastCall?: CallState;
	/** The child's latest piece of text, while it works. */
	lastText?: string;
}


export type OnChildUpdate = (result: SingleResult) => void;

export interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

/** The child's usage, summed over its assistant messages; `contextTokens` is the last message's. */
export type UsageStats = UsageState & { contextTokens: number };

export function emptyUsage(): UsageStats {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

export function createRunningResult(
	agent: string,
	task: string,
	options: { agentSource?: AgentSource | "unknown"; model?: string; thinking?: string; step?: number; spec?: string; taskRow?: number } = {},
): SingleResult {
	return {
		agent,
		agentSource: options.agentSource ?? "unknown",
		task,
		taskRow: options.taskRow,
		spec: options.spec,
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: emptyUsage(),
		model: options.model,
		thinking: options.thinking,
		step: options.step,
		startedAt: Date.now(),
		calls: [],
	};
}

/** One event of the child's stream into its result: messages, usage, the live tool calls. */
export function applyEvent(result: SingleResult, event: JsonAgentSessionEvent): void {
	if (event.type === "tool_execution_start") {
		const call: CallState & { at?: number } = { toolCallId: event.toolCallId, name: event.toolName, summary: summarizeCall(event.toolName, event.args), status: "running", at: Date.now() };
		result.calls.push(call);
		if (result.calls.length > MAX_CALLS) result.calls.shift();
		result.lastCall = call;
		return;
	}
	if (event.type === "tool_execution_end") {
		// By id: pi runs a message's calls in parallel and ends them in completion order, so two of one name may be out at once.
		const call = result.calls.find((candidate) => candidate.toolCallId === event.toolCallId && candidate.status === "running") as (CallState & { at?: number }) | undefined;
		if (call) {
			call.status = event.isError ? "error" : "ok";
			call.durationMs = Math.max(0, Date.now() - (call.at ?? Date.now()));
			delete call.at;
			// The row shows a call still out; a finished one only once nothing is.
			if (result.lastCall === call) result.lastCall = [...result.calls].reverse().find((candidate) => candidate.status === "running") ?? call;
		}
		return;
	}
	if (event.type !== "message_end") return;
	const eventMessage = event.message;
	if (eventMessage.role !== "user" && eventMessage.role !== "assistant" && eventMessage.role !== "toolResult") return;
	const message = eventMessage as Message;
	result.messages.push(message);
	if (message.role === "assistant") {
		result.usage.turns++;
		result.usage.input += message.usage.input;
		result.usage.output += message.usage.output;
		result.usage.cacheRead += message.usage.cacheRead;
		result.usage.cacheWrite += message.usage.cacheWrite;
		result.usage.cost += message.usage.cost.total;
		result.usage.contextTokens = message.usage.totalTokens;
		if (!result.model) result.model = message.model;
		result.stopReason = message.stopReason;
		result.errorMessage = message.errorMessage;
		const text = [...message.content].reverse().find((part) => part.type === "text")?.text;
		if (text && text.trim()) result.lastText = text.trim().slice(0, 200);
	}
}

/** The environment of a child: the parent's, plus the flag that keeps it from spawning children. */
export function envForChild(): NodeJS.ProcessEnv {
	return { ...process.env, PIKIT_SUBAGENT: "1" };
}

/** The piped launch: `pi` spawned here, every line of its stdout an event. */
export function launchPiped(
	result: SingleResult,
	invocation: { command: string; args: string[] },
	cwd: string,
	signal: AbortSignal | undefined,
	onUpdate: OnChildUpdate,
): { outcome: Promise<ProcessOutcome>; aborted: () => boolean } {
	let wasAborted = false;
	const outcome = new Promise<ProcessOutcome>((resolve) => {
		let settled = false;
		let exited = false;
		let closed = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let buffer = "";

		const processLine = (line: string) => {
			if (!line.trim()) return;
			let event: JsonAgentSessionEvent;
			try {
				event = JSON.parse(line) as JsonAgentSessionEvent;
			} catch {
				return;
			}
			applyEvent(result, event);
			onUpdate(result);
		};

		let proc: ReturnType<typeof spawn>;
		const finish = (final: ProcessOutcome) => {
			if (settled) return;
			settled = true;
			closed = true;
			if (killTimer) clearTimeout(killTimer);
			if (signal) signal.removeEventListener("abort", abortProcess);
			resolve(final);
		};
		const abortProcess = () => {
			if (closed || exited || proc.exitCode !== null || proc.signalCode !== null) return;
			if (!proc.kill("SIGTERM")) return;
			wasAborted = true;
			killTimer = setTimeout(() => {
				if (!closed && !exited) proc.kill("SIGKILL");
			}, 5000);
		};

		try {
			proc = spawn(invocation.command, invocation.args, {
				cwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				env: envForChild(),
			});
		} catch (error) {
			finish({ code: null, signal: null, spawnError: error instanceof Error ? error : new Error(String(error)) });
			return;
		}

		proc.stdout?.on("data", (data) => {
			// Split only the new text, so a long line arriving in many chunks is not rescanned per chunk.
			const lines = data.toString().split("\n");
			lines[0] = buffer + lines[0];
			buffer = lines.pop() || "";
			for (const line of lines) processLine(line);
		});
		proc.stderr?.on("data", (data) => {
			result.stderr += data.toString();
		});
		proc.on("exit", () => {
			exited = true;
		});
		proc.on("close", (code, terminationSignal) => {
			if (buffer.trim()) processLine(buffer);
			finish({ code, signal: terminationSignal });
		});
		proc.on("error", (error) => {
			finish({ code: null, signal: null, spawnError: error });
		});

		if (signal) {
			if (signal.aborted) abortProcess();
			else signal.addEventListener("abort", abortProcess, { once: true });
		}
	});
	return { outcome, aborted: () => wasAborted };
}
