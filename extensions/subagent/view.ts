/**
 * The live view of a subagent call: an overall bar and one row per child,
 * each with its own bar. Pure functions over the results, so the renderer
 * only colors what they return.
 */
import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import type { SingleResult } from "./child.ts";
import { taskTitle, taskTitles } from "./task.ts";

export const BAR_WIDTH = 8;
const OVERALL_WIDTH = 12;
/** The most a row's title, or its activity, takes; the rows' columns are as wide as their longest, within this. */
export const TITLE_WIDTH = 80;
export const ACTIVITY_WIDTH = 44;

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

/** A tool call's time: tenths under ten seconds, whole seconds to a minute, then minutes. */
export function durationText(ms: number): string {
	if (ms < 10_000) return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
	if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
	const minutes = Math.floor(ms / 60_000);
	return `${minutes}m ${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}s`;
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

/**
 * `text` in at most `width` cells, by display width, cut with an ellipsis. Not pi-tui's
 * `truncateToWidth`: that one closes the cut with `\x1b[0m`, a reset that also drops the tool
 * box's background for the rest of the line — the uneven fill of a row with a long title.
 */
export function cut(text: string, width: number): string {
	if (width <= 0) return "";
	if (visibleWidth(text) <= width) return text;
	if (width <= 1) return "…";
	// A wide glyph at the cut may take the boundary column with it: step back until the line fits.
	let columns = width - 1;
	let out = `${sliceByColumn(text, 0, columns)}…`;
	while (visibleWidth(out) > width && columns > 0) out = `${sliceByColumn(text, 0, --columns)}…`;
	return out;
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
		title: cut(taskTitle(result.task), TITLE_WIDTH),
		activity: cut(activity, ACTIVITY_WIDTH),
		elapsedMs,
		calls: result.calls.length,
		cost: result.usage.cost,
	};
}

export function rowsOf(results: SingleResult[], now: number): Row[] {
	const rows = results.map((result) => rowOf(result, now));
	const titles = taskTitles(results.map((result) => result.task));
	return rows.map((row, i) => ({ ...row, title: cut(titles[i], TITLE_WIDTH) }));
}

/** The overall bar's cells: filled to the settled share; failures mark their share at the end. */
export function overallCells(share: Overall, width = OVERALL_WIDTH): string {
	const filled = Math.round(share.fraction * width);
	return "#".repeat(filled) + ".".repeat(width - filled);
}

export function costText(cost: number): string {
	return cost > 0 ? `$${cost.toFixed(3)}` : "";
}
