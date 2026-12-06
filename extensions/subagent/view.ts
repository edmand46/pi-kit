/**
 * The live view of a subagent call: an overall bar and one row per child,
 * each with its own bar. Pure functions over the results, so the renderer
 * only colors what they return.
 */
import type { SingleResult } from "./child.ts";

export const BAR_WIDTH = 8;
const OVERALL_WIDTH = 12;
const TITLE_WIDTH = 44;
const ACTIVITY_WIDTH = 44;

/** The status colors, as pi theme names. */
export type RowColor = "success" | "error" | "warning" | "accent" | "dim";

export interface Overall {
	total: number;
	done: number;
	running: number;
	pending: number;
	failed: number;
	/** Settled children as a share of all, 0..1. */
	fraction: number;
	/** From the first child's start to the last one's end (or now). */
	elapsedMs: number;
}

export interface Row {
	status: SingleResult["status"];
	failed: boolean;
	/** The bar's cells: `#` filled, `.` empty, `>` the running block. */
	cells: string;
	color: RowColor;
	icon: string;
	agent: string;
	title: string;
	/** What the child is doing now, or how it ended. */
	activity: string;
	elapsedMs: number;
	calls: number;
	cost: number;
}

export function isFailed(result: SingleResult): boolean {
	return result.status === "failed" || result.status === "aborted";
}

export function elapsedText(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** A bar of `width` cells: full once settled, a block running along it while working, empty while waiting. */
export function barCells(status: SingleResult["status"], elapsedMs: number, width = BAR_WIDTH): string {
	if (status === "completed") return "#".repeat(width);
	if (status === "failed" || status === "aborted") return "#".repeat(width);
	if (status === "pending") return ".".repeat(width);
	// Three cells, two cells a second, wrapping round.
	const block = Math.min(3, width);
	const start = Math.floor(elapsedMs / 500) % (width - block + 1);
	return ".".repeat(start) + ">".repeat(block) + ".".repeat(width - start - block);
}

export function overall(results: SingleResult[], startedAt: number | undefined, now: number): Overall {
	const done = results.filter((result) => result.status === "completed").length;
	const failed = results.filter(isFailed).length;
	const running = results.filter((result) => result.status === "running").length;
	const total = results.length;
	const starts = results.map((result) => result.startedAt).filter((at): at is number => typeof at === "number");
	const ends = results.map((result) => result.endedAt ?? now);
	const from = startedAt ?? (starts.length ? Math.min(...starts) : now);
	const to = ends.length ? Math.max(...ends) : now;
	return {
		total,
		done,
		running,
		pending: results.filter((result) => result.status === "pending").length,
		failed,
		fraction: total ? (done + failed) / total : 0,
		elapsedMs: Math.max(0, to - from),
	};
}

const cut = (text: string, width: number): string => (text.length > width ? `${text.slice(0, width - 1)}…` : text);

/** The child's last assistant text: how a finished child reports. */
export function finalTextOf(result: SingleResult): string {
	let last = "";
	for (const message of result.messages) {
		if (message.role !== "assistant") continue;
		const text = message.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n")
			.trim();
		if (text) last = text;
	}
	return last;
}

export function rowOf(result: SingleResult, now: number): Row {
	const failed = isFailed(result);
	const color: RowColor = result.status === "completed" ? "success" : failed ? "error" : result.status === "running" ? "accent" : "dim";
	const elapsedMs = (result.endedAt ?? now) - (result.startedAt ?? now);
	// What a child is doing now; how it ended, in a word — its report follows below.
	const activity = result.status === "running" ? result.lastCall?.summary ?? "thinking…" : result.status === "completed" ? "done" : failed ? result.errorMessage ?? result.status : "pending";
	return {
		status: result.status,
		failed,
		cells: barCells(result.status, elapsedMs),
		color,
		icon: result.status === "running" ? "◐" : result.status === "completed" ? "✓" : failed ? "✗" : "○",
		agent: result.agent,
		title: cut(result.task.split(/\r?\n/, 1)[0].replace(/^#+\s*/, "").trim(), TITLE_WIDTH),
		activity: cut(activity, ACTIVITY_WIDTH),
		elapsedMs,
		calls: result.calls.length,
		cost: result.usage.cost,
	};
}

export function rowsOf(results: SingleResult[], now: number): Row[] {
	return results.map((result) => rowOf(result, now));
}

/** The overall bar's cells: filled to the settled share; failures mark their share at the end. */
export function overallCells(share: Overall, width = OVERALL_WIDTH): string {
	const filled = Math.round(share.fraction * width);
	return "#".repeat(filled) + ".".repeat(width - filled);
}

export function costText(cost: number): string {
	return cost > 0 ? `$${cost.toFixed(3)}` : "";
}
