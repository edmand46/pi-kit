/**
 * The subagent tool's row: while the children work, a bar per child and the
 * overall share; once settled, the rows stay as a summary above the report.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRunningResult, type SingleResult } from "../../extensions/subagent/child.ts";
import { applyEvent } from "../../extensions/subagent/child.ts";

const EXTENSION = fileURLToPath(new URL("../../extensions/subagent/index.ts", import.meta.url));
/** Colors as escape codes, as the real theme emits them; `plain` strips them. */
const theme = { fg: (token: string, text: string) => `\x1b[${token.length}m${text}\x1b[0m`, bold: (text: string) => text };
const plain = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
/** The bar as drawn: filled blocks and dim blocks alike read as blocks once the colors are stripped. */
const shape = (line: string): string => plain(line).replace(/[█]+/g, (m) => m).replace(/^(.)█+/, "$1");

function child(agent: string, task: string, status: SingleResult["status"], ago: number): SingleResult {
	const result = createRunningResult(agent, task);
	result.status = status;
	result.startedAt = Date.now() - ago;
	if (status === "completed") result.endedAt = Date.now() - 500;
	return result;
}

async function loadTool(): Promise<any> {
	let tool: unknown;
	const pi = new Proxy({} as Record<string, unknown>, {
		get: (_target, key: string) => (key === "registerTool" ? (definition: unknown) => (tool = definition) : () => () => {}),
	});
	const module = await import(EXTENSION);
	module.default(pi as never);
	assert.ok(tool, "the extension registers the subagent tool");
	return tool;
}

test("the row: the call header alone, then the live view with a bar per child, then the report with the rows kept", async () => {
	const tool = await loadTool();
	const args = { tasks: [{ agent: "explorer", task: "Part 1 — architecture and layering of the engine, a long task text" }, { agent: "explorer", task: "Part 2" }] };
	const state: { timer?: ReturnType<typeof setInterval> } = {};
	let invalidations = 0;
	const context: { state: typeof state; isPartial: boolean; expanded: boolean; invalidate: () => void } = { state, isPartial: true, expanded: false, invalidate: () => void invalidations++ };
	try {
		// Before any result: the mode, the scope and the tasks, once.
		const header = tool.renderCall(args, theme, context) as { render(width: number): readonly string[] };
		const headerLines = header.render(120).map(plain);
		assert.equal(headerLines.length, 3, "a title and the tasks, no more");
		assert.match(headerLines[0], /^subagent parallel \(2 tasks\) \[user\]$/);
		assert.equal(headerLines.filter((line) => line.includes("Part 1 — architecture")).length, 1);

		const running = child("solver", "### Task 2 — Rewrite the status line\n\nBody.", "running", 22_000);
		applyEvent(running, { type: "tool_execution_start", toolCallId: "c1", toolName: "edit", args: { path: "src/b.ts" } } as never);
		const results = [child("explorer", "### Task 1 — Map the modules", "completed", 60_000), running, child("worker", "Task 3 — Ship it", "pending", 0)];
		const result = { content: [{ type: "text" as const, text: "" }], details: { mode: "parallel" as const, results, isError: false } };

		// The result render only stores; the call render draws, or the two would stack.
		const stored = tool.renderResult(result, { expanded: false }, theme, context) as { render(width: number): readonly string[] };
		assert.deepEqual(stored.render(120), [], "the result render adds no lines");
		const live = tool.renderCall(args, theme, context) as { render(width: number): readonly string[] };
		const lines = live.render(120).map(plain);
		assert.equal(lines.filter((line) => line.includes("Part 1 — architecture")).length, 0, "the call header gives way to the live view");
		assert.match(lines[0], /^subagent parallel · 1\/3 done · 1 running · /);
		assert.match(lines[1], /^█{7}█{13} 33%$/, "a third of twenty cells");
		assert.equal(lines.length, 2 + results.length, "a header, the overall bar, and a row per child");
		assert.match(lines[2], /^█{10} ✓ explorer\s+Task 1 — Map the modules\s+done\s+· \d+s$/);
	const raw = live.render(120) as readonly string[];
	assert.match(raw[1], /^\x1b\[\d+m█{7}\x1b\[0m\x1b\[\d+m█{13}\x1b\[0m(?:\x1b\[\d+m)? 33%/, "the share colored, the rest dim: a track");
		assert.match(lines[3], /^█{10} ◐ solver\s+Task 2 — Rewrite the status line\s+edit src\/b\.ts\s+· \d+s · 1 calls$/);
		assert.match(lines[4], /^█{10} ○ worker\s+Task 3 — Ship it\s+pending\s+· \d+s$/);
		assert.ok(lines.every((line) => line.length <= 120), "no line wider than the terminal");
		assert.ok(state.timer, "the view ticks while partial");

		// A narrow terminal: the title and the activity give, the bar and the facts stay.
		const narrow = (live.render(70) as readonly string[]).map(plain);
		assert.ok(narrow.every((line) => line.length <= 70), `every line fits 70 (${narrow.map((line) => line.length).join(",")})`);
		assert.match(narrow[3], /^█{10} ◐ solver\s+Task 2.*…\s*edit src\/b\.ts\s+· \d+s · 1 calls$/, "the title is cut, the bar and the facts stay");
		assert.match(narrow[2], /^██████████ ✓ explorer\s+Task 1.*…\s*done\s+· \d+s$/, "so is a long title");

		context.isPartial = false;
		tool.renderResult(result, { expanded: false }, theme, context);
		const settled = tool.renderCall(args, theme, context) as { render(width: number): readonly string[] };
		const settledLines = settled.render(120).map(plain);
		assert.ok(settledLines.some((line) => line.includes("Task 1 — Map the modules") && line.includes("done")), "the rows stay as a summary");
		assert.equal(state.timer, undefined, "the tick stops once settled");
		assert.equal(invalidations, 0, "nothing to invalidate before the tick");
	} finally {
		if (state.timer) clearInterval(state.timer);
	}
});
