/**
 * How one child runs and how its stream updates its result. Two launches:
 * piped (`pi` spawned directly, its stdout read here) and Herdr (`hc run`,
 * the child a core terminal; its stream read back from the file `tee` writes
 * and its end from `hc get`). Both feed the same `applyEvent`.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentSource } from "./agents.ts";
import { buildHerdrArgv, hcExec, hcName, herdrMode, parseHcGet, parseHcRun, summarizeCall, type HerdrKeep } from "./herdr.ts";
import type { CallState, ChildStatus, UsageState } from "./state-file.ts";

const MAX_CALLS = 60;
const HERDR_POLL_MS = 300;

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
	/** The Herdr terminal showing this child, when it runs as one. */
	terminal: string | null;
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

/** Usage as the result and the state file both carry it. */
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
		terminal: null,
		startedAt: Date.now(),
		calls: [],
	};
}

/** One event of the child's stream into its result: messages, usage, the live tool calls. */
export function applyEvent(result: SingleResult, event: JsonAgentSessionEvent): void {
	if (event.type === "tool_execution_start") {
		const call: CallState & { at?: number } = { name: event.toolName, summary: summarizeCall(event.toolName, event.args), status: "running", at: Date.now() };
		result.calls.push(call);
		if (result.calls.length > MAX_CALLS) result.calls.shift();
		result.lastCall = call;
		return;
	}
	if (event.type === "tool_execution_end") {
		const call = [...result.calls].reverse().find((candidate) => candidate.name === event.toolName && candidate.status === "running") as (CallState & { at?: number }) | undefined;
		if (call) {
			call.status = event.isError ? "error" : "ok";
			call.durationMs = Math.max(0, Date.now() - (call.at ?? Date.now()));
			delete call.at;
			result.lastCall = call;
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

function envForChild(): NodeJS.ProcessEnv {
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

export interface HerdrLaunch {
	herdr: NonNullable<ReturnType<typeof herdrMode>>;
	runId: string;
	index: number;
	/** The run's terminal names by child: the agent and the task's title. */
	names?: string[];
	/** What becomes of the terminals once the run is over. */
	keep?: HerdrKeep;
	/** The directory the events file lives in; removed by the caller. */
	eventsDir: string;
	previewPath: string;
	nodePath: string;
	/** Forwarded to the child: the core spawns it, so the parent's environment is not inherited. */
	env: Record<string, string>;
}

/**
 * The Herdr launch: `hc run` makes the child a core terminal; its events are
 * tailed from the file `tee` writes and its end read from `hc get`. Resolves
 * with undefined when `hc` could not start it, so the caller falls back to
 * the piped launch.
 */
export function launchHerdr(
	result: SingleResult,
	invocation: { command: string; args: string[] },
	cwd: string,
	agent: string,
	spec: HerdrLaunch,
	signal: AbortSignal | undefined,
	onUpdate: OnChildUpdate,
): { outcome: Promise<ProcessOutcome | undefined>; aborted: () => boolean } {
	let wasAborted = false;
	const eventsPath = path.join(spec.eventsDir, `child-${spec.index}-${spec.runId}.jsonl`);
	const argv = buildHerdrArgv({
		hc: spec.herdr.hc,
		name: spec.names?.[spec.index - 1] ?? hcName(agent, spec.index, spec.runId),
		cwd,
		agent,
		runId: spec.runId,
		taskRow: result.taskRow,
		rm: spec.keep === "never",
		piInvocation: invocation,
		eventsPath,
		previewPath: spec.previewPath,
		nodePath: spec.nodePath,
		env: spec.env,
	});
	let settled = false;
	const outcome = new Promise<ProcessOutcome | undefined>(async (resolve) => {
		const settle = (value: ProcessOutcome | undefined) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		const hc = spec.herdr.hc;
		let address: string | undefined;
		try {
			const started = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
				const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"] });
				const stdout: string[] = [];
				const stderr: string[] = [];
				child.stdout.on("data", (data) => stdout.push(data.toString()));
				child.stderr.on("data", (data) => stderr.push(data.toString()));
				child.on("error", (error) => done({ code: null, stdout: stdout.join(""), stderr: error.message }));
				child.on("close", (code) => done({ code, stdout: stdout.join(""), stderr: stderr.join("") }));
			});
			const run = parseHcRun(started.stdout);
			if (!("address" in run)) {
				result.stderr += `hc run: ${run.error}${started.stderr ? ` · ${started.stderr.trim()}` : ""}\n`;
				return settle(undefined);
			}
			address = run.address;
			result.terminal = address;
			onUpdate(result);

			let offset = 0;
			let buffer = "";
			const tail = async () => {
				let text: string;
				try {
					text = await fs.promises.readFile(eventsPath, "utf8");
				} catch {
					return;
				}
				if (text.length <= offset) return;
				const fresh = text.slice(offset);
				offset = text.length;
				const lines = fresh.split("\n");
				lines[0] = buffer + lines[0];
				buffer = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.trim()) continue;
					try {
						applyEvent(result, JSON.parse(line) as JsonAgentSessionEvent);
						onUpdate(result);
					} catch {
						/* not an event line */
					}
				}
			};
			for (;;) {
				await tail();
				const state = await hcExec(hc, ["get", address], cwd).then((r) => parseHcGet(r.stdout)).catch(() => undefined);
				if (signal?.aborted) {
					wasAborted = true;
					await hcExec(hc, ["kill", address], cwd).catch(() => undefined);
					await tail();
					return settle({ code: null, signal: "SIGTERM" });
				}
				if (state?.state === "finished") {
					await tail();
					return settle({ code: state.exit_code, signal: null });
				}
				await new Promise((wait) => setTimeout(wait, HERDR_POLL_MS));
			}
		} catch (error) {
			result.stderr += `${error instanceof Error ? error.message : String(error)}\n`;
			if (address) await hcExec(hc, ["kill", address], cwd).catch(() => undefined);
			return settle(undefined);
		}
	});
	return { outcome, aborted: () => wasAborted };
}
