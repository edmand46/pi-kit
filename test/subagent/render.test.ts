/**
 * The subagent tool's row, in pi's order: within a pass the call region renders first, then the
 * result region (`ToolExecutionComponent.updateDisplay`). The header stands alone until a result
 * arrives; the result then draws — a bar per child and the overall share while the children work,
 * the report with the rows kept once settled — on the very pass it arrives.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fileURLToPath } from "node:url";
import { applyEvent, createRunningResult, type SingleResult } from "../../extensions/subagent/child.ts";

const EXTENSION = fileURLToPath(new URL("../../extensions/subagent/index.ts", import.meta.url));
/** Colors as escape codes, as the real theme emits them; `plain` strips them. */
const theme = { fg: (token: string, text: string) => `\x1b[${token.length}m${text}\x1b[0m`, bold: (text: string) => text };
const plain = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();

interface Tool {
	renderCall(args: any, theme: any, context: any): { render(width: number): readonly string[] };
	renderResult(result: any, options: any, theme: any, context: any): { render(width: number): readonly string[] };
}

function child(agent: string, task: string, status: SingleResult["status"], ago: number): SingleResult {
	const result = createRunningResult(agent, task);
	result.status = status;
	result.startedAt = Date.now() - ago;
	if (status === "completed") result.endedAt = Date.now() - 500;
	return result;
}

async function loadTool(): Promise<Tool> {
	let tool: Tool | undefined;
	const pi = new Proxy({} as Record<string, unknown>, {
		get: (_target, key: string) => (key === "registerTool" ? (definition: Tool) => (tool = definition) : () => () => {}),
	});
	const module = await import(EXTENSION);
	module.default(pi as never);
	assert.ok(tool, "the extension registers the subagent tool");
	return tool;
}

/** The row's state across passes, as pi keeps it, and one pass: the call region, then the result region. */
function row() {
	const state: { timer?: ReturnType<typeof setInterval> } = {};
	let invalidations = 0;
	const context = { state, isPartial: true, expanded: false, invalidate: () => void invalidations++ };
	const pass = (tool: Tool, args: unknown, result?: unknown, partial = true): string[] => {
		context.isPartial = partial;
		const call = tool.renderCall(args, theme, context).render(120);
		const res = result ? tool.renderResult(result, { expanded: context.expanded }, theme, context).render(120) : [];
		return [...call, ...res].map(plain).filter((line) => line.trim());
	};
	return { state, context, pass, invalidations: () => invalidations };
}

test("the row in pi's order: the header alone, the live view from the first partial, the report on the pass it arrives", async () => {
	const tool = await loadTool();
	const args = { tasks: [{ agent: "explorer", task: "Part 1 — architecture and layering of the engine, a long task text" }, { agent: "explorer", task: "Part 2" }] };
	const { state, context, pass, invalidations } = row();
	try {
		// Before any result: the mode, the scope and the tasks, once.
		const header = pass(tool, args);
		assert.equal(header.length, 3, "a title and the tasks, no more");
		assert.match(header[0], /^subagent parallel \(2 tasks\) \[user\]$/);
		assert.equal(header.filter((line) => line.includes("Part 1 — architecture")).length, 1);

		const running = child("solver", "### Task 2 — Rewrite the status line\n\nBody.", "running", 22_000);
		applyEvent(running, { type: "tool_execution_start", toolCallId: "c1", toolName: "edit", args: { path: "src/b.ts" } } as never);
		const results = [child("explorer", "### Task 1 — Map the modules", "completed", 60_000), running, child("worker", "Task 3 — Ship it", "pending", 0)];
		const partial = { content: [{ type: "text" as const, text: "" }], details: { mode: "parallel" as const, results, isError: false } };

		// The first partial: the live view is on screen in the same pass, the header above it once more.
		const first = pass(tool, args, partial);
		assert.match(first[0], /^subagent parallel \(2 tasks\)/, "the header, for this one pass");
		assert.ok(first.some((line) => /━{4}─{8} 33%/.test(line)), "and the live view under it, already");

		const live = pass(tool, args, partial);
		assert.equal(live.filter((line) => line.includes("Part 1 — architecture")).length, 0, "the call header gives way to the live view");
		assert.match(live[0], /^subagent parallel ━{4}─{8} 33% · 1\/3 done · 1 running · /, "the overall bar sits in the header");
		assert.equal(live.length, 1 + results.length, "a header and a row per child");
		assert.match(live[1], /^━{8} ✓ explorer\s+Task 1 — Map the modules\s+done\s+· \d+s$/);
		const raw = tool.renderResult(partial, { expanded: false }, theme, context).render(120) as readonly string[];
		assert.match(raw[0], / \x1b\[\d+m━{4}\x1b\[0m\x1b\[\d+m─{8}\x1b\[0m\x1b\[\d+m 33%/, "the share colored, the rest dim: a track");
		assert.match(live[2], /^─{2}━{3}─{3} ◐ solver\s+Task 2 — Rewrite the status line\s+edit src\/b\.ts\s+· \d+s · 1 calls$/);
		assert.match(live[3], /^─{8} ○ worker\s+Task 3 — Ship it\s+pending\s+· \d+s$/);
		assert.ok(live.every((line) => line.length <= 120), "no line wider than the terminal");
		assert.ok(state.timer, "the view ticks while partial");

		// A narrow terminal: the title and the activity give, the bar and the facts stay.
		const narrow = tool.renderResult(partial, { expanded: false }, theme, context).render(70).map(plain);
		assert.ok(narrow.every((line) => line.length <= 70), `every line fits 70 (${narrow.map((line) => line.length).join(",")})`);
		assert.match(narrow[2], /^─{2}━{3}─{3} ◐ solver\s+Task 2.*…\s+edit src\/b\.ts\s+· \d+s · 1 calls$/, "the title is cut, a cell stays between it and the activity, the bar and the facts stay");
		assert.match(narrow[1], /^━{8} ✓ explorer\s+Task 1.*…\s*done\s+· \d+s$/, "so is a long title");

		// Settled: the report on the pass it arrives, the rows kept as a summary; the tick stops.
		const final = {
			content: [{ type: "text" as const, text: "" }],
			details: { mode: "parallel" as const, results: results.map((result) => ({ ...result, status: "completed" as const, endedAt: Date.now() })), isError: false },
		};
		const settled = pass(tool, args, final, false);
		assert.match(settled[0], /^✓ parallel 3\/3 tasks$/, "the report's own header, right away");
		assert.match(settled[1], /^━{8} ✓ explorer\s+Task 1 — Map the modules\s+done\s+· [\dms ]+$/, "the rows right under the header, as a summary");
		assert.match(settled[3], /^━{8} ✓ worker\s+Task 3 — Ship it\s+done\s+· [\dms ]+$/);
		const firstSection = settled.findIndex((line) => line.startsWith("───"));
		assert.ok(firstSection > 3, `the sections follow the rows (${firstSection})`);
		assert.equal(state.timer, undefined, "the tick stops once settled");
		assert.equal(invalidations(), 0, "nothing to invalidate before the tick");
	} finally {
		if (state.timer) clearInterval(state.timer);
	}
});

/** pi's own row for the tool: what is on screen, and the live view's tick. */
function piRow(tool: Tool, args: unknown, toolCallId: string) {
	const component = new ToolExecutionComponent("subagent", toolCallId, args, {}, tool as never, { requestRender() {} } as never, process.cwd());
	const screen = (): string[] => (component.render(120) as readonly string[]).map((line) => plain(line).trim()).filter(Boolean);
	const tick = (component as unknown as { rendererState: { timer?: ReturnType<typeof setInterval> } }).rendererState;
	return { component, screen, tick };
}

test("a wide glyph counts as two cells: a CJK or emoji title still fits the terminal", async () => {
	const tool = await loadTool();
	const { state, context, pass } = row();
	try {
		const wide = child("explorer", "日本語のタイトルです — очень длинный заголовок задачи 🚀🚀🚀", "running", 3_000);
		applyEvent(wide, { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "src/日本/ファイル.ts" } } as never);
		const partial = { content: [{ type: "text" as const, text: "" }], details: { mode: "single" as const, results: [wide], isError: false } };
		pass(tool, { agent: "explorer", task: "x" }, partial);
		const lines = tool.renderResult(partial, { expanded: false }, theme, context).render(80).map(plain);
		assert.ok(lines.every((line) => visibleWidth(line) <= 80), `every line fits 80 cells (${lines.map(visibleWidth).join(",")})`);
		assert.match(lines[1], /…/, "the title is cut");
	} finally {
		if (state.timer) clearInterval(state.timer);
	}
});

test("pi's ToolExecutionComponent: the live view from the first partial, the report right after the end — no Ctrl+O", async () => {
	initTheme("dark");
	const tool = await loadTool();
	const args = { agent: "explorer", task: "What is 2+2?" };
	const { component, screen, tick } = piRow(tool, args, "call-1");
	try {
		assert.deepEqual(screen(), ["subagent explorer [user]", "What is 2+2?"], "the header alone before any result");

		const running = child("explorer", "What is 2+2?", "running", 3_000);
		applyEvent(running, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "echo hi" } } as never);
		const partial = { content: [{ type: "text" as const, text: "" }], details: { mode: "single" as const, results: [running], isError: false }, isError: false };
		component.updateResult(partial, true);
		const live = screen();
		assert.ok(live.some((line) => line.includes("bash echo hi")), `the live view from the first partial: ${live.join(" | ")}`);
		assert.ok(live.includes("subagent explorer [user]"), "the header above it, for this one pass");
		component.updateResult(partial, true);
		assert.ok(!screen().includes("subagent explorer [user]"), "the header gives way");

		const done = child("explorer", "What is 2+2?", "completed", 3_000);
		done.messages = [{ role: "assistant", content: [{ type: "text", text: "4" }], usage: {} } as never];
		component.updateResult({ content: [{ type: "text", text: "4" }], details: { mode: "single", results: [done], isError: false }, isError: false, durationMs: 3000 });
		const atEnd = screen();
		assert.ok(atEnd.includes("4"), `the report on the pass the call ends: ${atEnd.join(" | ")}`);
		assert.ok(!atEnd.some((line) => line.includes("running")), "nothing left saying running");
		assert.equal(tick.timer, undefined, "the tick stops");
	} finally {
		if (tick.timer) clearInterval(tick.timer);
	}
});

test("pi's ToolExecutionComponent, a call aborted mid-run: the error text replaces the live view and the tick stops", async () => {
	initTheme("dark");
	const tool = await loadTool();
	const args = { agent: "explorer", task: "What is 2+2?" };
	const { component, screen, tick } = piRow(tool, args, "call-2");
	try {
		const running = child("explorer", "What is 2+2?", "running", 3_000);
		running.lastCall = { toolCallId: "c1", name: "bash", summary: "bash echo hi", status: "running" };
		component.updateResult({ content: [{ type: "text", text: "" }], details: { mode: "single", results: [running], isError: false }, isError: false }, true);
		assert.ok(screen().some((line) => line.includes("bash echo hi")) && tick.timer, "the live view, ticking");

		// Esc mid-run, as pi reports it to a pending tool: a bare error text, no details.
		component.updateResult({ content: [{ type: "text", text: "Operation aborted" }], isError: true });
		const aborted = screen();
		assert.ok(aborted.includes("Operation aborted"), `the error text: ${aborted.join(" | ")}`);
		assert.ok(!aborted.some((line) => line.includes("running") || line.includes("bash echo hi")), "nothing left of the live view");
		assert.equal(tick.timer, undefined, "the tick stops");
	} finally {
		if (tick.timer) clearInterval(tick.timer);
	}
});
