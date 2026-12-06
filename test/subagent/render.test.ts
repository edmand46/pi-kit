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
const theme = { fg: (_token: string, text: string) => text, bold: (text: string) => text };
const plain = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();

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

test("renderResult: the live view has an overall bar and a bar per child; the settled view keeps the rows as a summary", async () => {
	const tool = await loadTool();
	const running = child("solver", "### Task 2 — Rewrite the status line\n\nBody.", "running", 22_000);
	applyEvent(running, { type: "tool_execution_start", toolCallId: "c1", toolName: "edit", args: { path: "src/b.ts" } } as never);
	const results = [child("explorer", "### Task 1 — Map the modules", "completed", 60_000), running, child("worker", "Task 3 — Ship it", "pending", 0)];
	const result = { content: [{ type: "text" as const, text: "" }], details: { mode: "parallel" as const, results, isError: false } };
	const state: { timer?: ReturnType<typeof setInterval> } = {};
	let invalidations = 0;
	const context: { state: typeof state; isPartial: boolean; invalidate: () => void } = { state, isPartial: true, invalidate: () => void invalidations++ };

	try {
	const live = tool.renderResult(result, { expanded: false }, theme, context as never) as { render(width: number): readonly string[] };
	const lines = live.render(120).map(plain);
	assert.match(lines[0], /^subagent parallel · 1\/3 done · 1 running · /);
	assert.match(lines[1], /^███████░░░░░░░░░░░░░ 33%$/, "a third of twenty cells");
	assert.equal(lines.length, 2 + results.length, "a header, the overall bar, and a row per child");
	assert.match(lines[2], /^██████████ ✓ explorer\s+Task 1 — Map the modules\s+done · \d+s$/);
	assert.match(lines[3], /^░+███░+ ◐ solver\s+Task 2 — Rewrite the status line\s+edit src\/b\.ts · \d+s · 1 calls$/);
	assert.match(lines[4], /^░░░░░░░░░░ ○ worker\s+Task 3 — Ship it\s+pending · \d+s$/);
	assert.ok(state.timer, "the view ticks while partial");
	assert.equal(invalidations, 0, "nothing to invalidate yet");

	context.isPartial = false;
	const settled = tool.renderResult(result, { expanded: false }, theme, context as never) as { render(width: number): readonly string[] };
	const settledLines = settled.render(120).map(plain);
	assert.ok(settledLines.some((line) => line.includes("Task 1 — Map the modules") && line.includes("done")), "the rows stay as a summary");
	assert.equal(state.timer, undefined, "the tick stops once settled");
	} finally {
		if (state.timer) clearInterval(state.timer);
	}
});
