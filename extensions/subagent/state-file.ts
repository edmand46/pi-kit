/**
 * The live state of one subagent run, written for UIs outside this process —
 * Herdr's `pi-swarm` mod first — to `<agent-dir>/subagents/<runId>.json`, on
 * every event, atomically. The file stays after the run as its record; files
 * older than a day are pruned at the next run.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plan } from "./herdr.ts";

export const RUN_STATE_VERSION = 1;
export const RUN_STATES_DIR = "subagents";
const PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;

export type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";

export interface CallState {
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

export interface ChildState {
	index: number;
	agent: string;
	task: string;
	/** The plan row this task implements, when the task text says so. */
	taskRow?: number;
	spec?: string;
	status: ChildStatus;
	/** The Herdr terminal showing this child, when it runs as one. */
	terminal: string | null;
	model?: string;
	thinking?: string;
	startedAt?: number;
	endedAt?: number;
	calls: number;
	lastCall?: CallState;
	/** The child's latest piece of text, while it works. */
	lastText?: string;
	finalText?: string;
	error?: string;
	usage: UsageState;
}

export interface TodoItem {
	id?: string;
	text: string;
	status: string;
}

export interface RunState {
	version: typeof RUN_STATE_VERSION;
	runId: string;
	/** The parent pi session. */
	parentSession: string;
	/** The Herdr terminal the parent runs in, when it does. */
	parentTerminal: string | null;
	mode: "single" | "parallel" | "chain";
	cwd: string;
	startedAt: number;
	endedAt?: number;
	/** The plan the tasks implement, when a `spec` named one. */
	plan?: Plan;
	/** The parent's latest todo list, when the `todo` tool wrote one this session. */
	todos?: TodoItem[];
	children: ChildState[];
}

export function newRunId(now = Date.now()): string {
	const random = Math.random().toString(36).slice(2, 6);
	return `${now.toString(36)}-${random}`;
}

export function runStatesDir(agentDir: string): string {
	return join(agentDir, RUN_STATES_DIR);
}

export function runStatePath(agentDir: string, runId: string): string {
	return join(runStatesDir(agentDir), `${runId}.json`);
}

/** Write the state so a reader never sees a half file: a temp file, then a rename. */
export function writeRunState(agentDir: string, state: RunState): string {
	const dir = runStatesDir(agentDir);
	mkdirSync(dir, { recursive: true });
	const target = runStatePath(agentDir, state.runId);
	const tmp = `${target}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(state)}\n`);
	renameSync(tmp, target);
	return target;
}

/** Remove finished runs older than a day; a live run (no `endedAt`) is never removed. */
export function pruneRunStates(agentDir: string, now = Date.now(), keepMs = PRUNE_AFTER_MS): number {
	const dir = runStatesDir(agentDir);
	let removed = 0;
	let names: string[] = [];
	try {
		names = readdirSync(dir);
	} catch {
		return 0;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const file = join(dir, name);
		try {
			const state = JSON.parse(readFileSync(file, "utf8")) as Partial<RunState>;
			if (state.endedAt !== undefined && now - state.endedAt > keepMs) {
				rmSync(file);
				removed += 1;
			} else if (state.endedAt === undefined && now - (state.startedAt ?? now) > keepMs) {
				rmSync(file);
				removed += 1;
			}
		} catch {
			rmSync(file);
			removed += 1;
		}
	}
	return removed;
}

/**
 * Collects a run's state and writes it at most every `intervalMs`, however
 * many events arrive; `flush()` writes what is pending now, `end()` flushes
 * and stops. Nothing is written before the first `update`.
 */
export class RunWriter {
	readonly state: RunState;
	private readonly agentDir: string;
	private readonly intervalMs: number;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private dirty = false;
	constructor(agentDir: string, state: RunState, intervalMs = 100) {
		this.agentDir = agentDir;
		this.state = state;
		this.intervalMs = intervalMs;
	}

	/** Change the state; the file follows within the interval. */
	update(mutate: (state: RunState) => void): void {
		mutate(this.state);
		this.dirty = true;
		if (this.timer !== undefined) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.flush();
		}, this.intervalMs);
	}

	flush(): void {
		if (!this.dirty) return;
		this.dirty = false;
		try {
			writeRunState(this.agentDir, this.state);
		} catch {
			/* a UI that cannot be told loses nothing */
		}
	}

	end(): void {
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = undefined;
		this.state.endedAt = Date.now();
		this.dirty = true;
		this.flush();
	}
}

/** The file's mtime, for sorting runs; undefined when it does not exist. */
export function runStateMtime(file: string): number | undefined {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return undefined;
	}
}
