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
/** Colors as escape codes, as the real theme emits them — a color closed by the default-fg code, never `\x1b[0m`, which would also drop the box's background; `plain` strips them. */
const theme = { fg: (token: string, text: string) => `\x1b[${token.length}m${text}\x1b[39m`, bold: (text: string) => text };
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
		assert.match(raw[0], / \x1b\[\d+m━{4}\x1b\[39m\x1b\[\d+m─{8}\x1b\[39m\x1b\[\d+m 33%/, "the share colored, the rest dim: a track");
		assert.match(live[2], /^─{2}━{3}─{3} ◐ solver\s+Task 2 — Rewrite the status line\s+edit src\/b\.ts\s+· \d+s · 1 calls$/);
		assert.match(live[3], /^─{8} ○ worker\s+Task 3 — Ship it\s+pending\s+· \d+s$/);
		assert.ok(live.every((line) => line.length <= 120), "no line wider than the terminal");
		assert.ok(state.timer, "the view ticks while partial");

		// A narrow terminal: the title and the activity give, the bar and the facts stay.
		const narrow = tool.renderResult(partial, { expanded: false }, theme, context).render(70).map(plain);
		assert.ok(narrow.every((line) => line.length <= 70), `every line fits 70 (${narrow.map((line) => line.length).join(",")})`);
		assert.match(narrow[2], /^─{2}━{3}─{3} ◐ solver\s+Task 2.*…\s+edit src\/b\.ts\s+· \d+s · 1 calls$/, "the title is cut, the activity stays, the bar and the facts stay");
		assert.match(narrow[1], /^━{8} ✓ explorer\s+Task 1 — Map the modules  done · \d+s$/, "a title that fits keeps whole: the facts follow it at once");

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

/**
 * The grilling's explorer calls share a preamble ("Answer each question from the code…") over three
 * numbered lists: the header and the rows show the questions, not the preamble three times, and
 * the columns take no more room than their content — no gap under a short "done".
 */
test("siblings that share a preamble read apart in the header and the rows; the columns are as wide as their content", async () => {
	const tool = await loadTool();
	const preamble = "Answer each question from the code in this repository, with path:line evidence. Quote short.";
	const args = {
		tasks: [
			{ agent: "explorer", task: `${preamble}\n1. Where is the gate read?\n2. Who calls it?` },
			{ agent: "explorer", task: `${preamble}\n1. What does the footer show?` },
			{ agent: "explorer", task: `${preamble}\n1. Which rows of a plan are ready?` },
		],
	};
	const { state, pass } = row();
	try {
		const header = pass(tool, args);
		assert.ok(
			header[1]?.endsWith("1. Where is the gate read?") && header[2]?.endsWith("1. What does the footer show?") && header[3]?.endsWith("1. Which rows of a plan are ready?"),
			`the call shows the questions, not the preamble three times (${header.join(" | ")})`,
		);
		const results = args.tasks.map((t, i) => child("explorer", t.task, "completed", 40_000 + i * 1000));
		const final = { content: [{ type: "text" as const, text: "" }], details: { mode: "parallel" as const, results, isError: false } };
		// The call header still shows on this pass (no partial came before it); the rows are the lines with a bar.
		const rows = pass(tool, args, final, false).filter((line) => line.startsWith("━"));
		assert.equal(rows.length, 3, "a row per child");
		assert.match(rows[0], /^━{8} ✓ explorer\s+1\. Where is the gate read\?\s+done\s+· \d+s$/);
		assert.match(rows[1], /^━{8} ✓ explorer\s+1\. What does the footer show\?\s+done\s+· \d+s$/);
		assert.match(rows[2], /^━{8} ✓ explorer\s+1\. Which rows of a plan are ready\?\s+done · \d+s$/, "the longest title sets no column any more: the facts follow it at once");
		for (const line of rows) assert.ok(!/ {12,}/.test(line), `no gap under a short "done" (${JSON.stringify(line)})`);
	} finally {
		if (state.timer) clearInterval(state.timer);
	}
});

/**
 * A cut title or activity leaves no `\x1b[0m` inside the line: a reset there also drops the tool box's
 * background for the rest of the line — the uneven fill of a row with a long command.
 */
test("a cut title or activity leaves no reset inside the line: the box's fill stays even", async () => {
	const tool = await loadTool();
	const { state, context } = row();
	try {
		const long = child("solver", `Task 2 — ${"a very long section heading that runs well past the title column ".repeat(2)}`, "running", 5_000);
		applyEvent(long, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: `echo ${"x".repeat(90)}` } } as never);
		const partial = { content: [{ type: "text" as const, text: "" }], details: { mode: "single" as const, results: [long], isError: false } };
		const lines = tool.renderResult(partial, { expanded: false }, theme, context).render(120) as string[];
		assert.ok(lines.some((line) => line.includes("…")), "the title and the activity are cut");
		assert.ok(lines.every((line) => !line.includes("\x1b[0m")), `no reset inside a line (${lines.map((line) => (line.match(/\x1b\[0m/g) ?? []).length).join(",")})`);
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

/** A settled report, expanded or collapsed, on its own: no call header. */
function report(tool: Tool, result: unknown, expanded: boolean): string[] {
	const context = { state: {}, isPartial: false, expanded, invalidate: () => {} };
	return tool.renderResult(result, { expanded }, theme, context).render(120).map(plain).map((line) => line.trimEnd());
}

test("the expanded chain and parallel reports: header, rows, a gap, a section per child, the total", async () => {
	const tool = await loadTool();
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.001 } };
	const ok = child("explorer", "Map it", "completed", 60_000);
	ok.step = 1;
	applyEvent(ok, { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "src/a.ts" } }], usage } } as never);
	applyEvent(ok, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "It is in src/a.ts." }], usage } } as never);
	const bad = child("worker", "Ship it", "failed", 30_000);
	bad.step = 2;
	applyEvent(bad, { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "t2", name: "edit", arguments: { path: "src/b.ts" } }], usage: { ...usage, input: 5 } } } as never);
	bad.errorMessage = "exited with code 1"; // as runSingleAgent sets it once the stream is over
	const after = (lines: string[], prefix: string): number => lines.findIndex((line) => line.startsWith(prefix));

	const parallel = report(tool, { content: [], details: { mode: "parallel", results: [ok, bad], isError: true } }, true);
	assert.match(parallel[0], /^◐ parallel 1\/2 tasks$/, "a failure among them: the half icon");
	assert.match(parallel[1], /^━{8} ✓ explorer\s+Map it\s+done\s+/, "the rows under the header");
	assert.match(parallel[2], /^━{8} ✗ worker\s+Ship it\s+exited with code 1/);
	const first = after(parallel, "─── explorer ✓");
	assert.equal(first, 4, "a blank line, then the first section");
	assert.ok(parallel[first + 1].startsWith("Task: Map it"));
	assert.equal(parallel[first + 2], "→ read src/a.ts", "the tool calls");
	assert.equal(parallel[first + 3], "", "a gap before the report");
	assert.equal(parallel[first + 4], "It is in src/a.ts.", "the output as markdown");
	const usageLine = after(parallel, "2 turns ↑2 ↓2 $0.0020");
	assert.ok(usageLine > first + 4, "the child's usage after its output");
	const second = after(parallel, "─── worker ✗");
	assert.equal(parallel[second - 1], "", "a gap before the next section");
	assert.ok(second > usageLine);
	assert.ok(parallel[second + 1].startsWith("Task: Ship it"));
	assert.equal(parallel[second + 2], "Error: exited with code 1");
	assert.equal(parallel[second + 3], "→ edit src/b.ts");
	const total = after(parallel, "Total: 3 turns ↑7 ↓3 $0.0030");
	assert.ok(total > second + 3 && parallel[total - 1] === "", "the total after a gap, last");
	assert.ok(!parallel.some((line) => line.includes("Ctrl+O")), "no hint when expanded");

	const chain = report(tool, { content: [], details: { mode: "chain", results: [ok, bad], isError: true } }, true);
	assert.match(chain[0], /^✗ chain 1\/2 steps$/);
	assert.match(chain[1], /^━{8} ✓ explorer\s+Map it\s+done\s+/);
	const step1 = after(chain, "─── Step 1: explorer ✓");
	assert.equal(step1, 4);
	assert.ok(chain[step1 + 1].startsWith("Task: Map it"));
	assert.equal(chain[step1 + 2], "→ read src/a.ts");
	assert.ok(chain.includes("─── Step 2: worker ✗") && chain.includes("Error: exited with code 1"));
	assert.ok(chain.includes("Total: 3 turns ↑7 ↓3 $0.0030") && !chain.includes("Ctrl+O"));
});

test("the report shows how a child's calls went: ✗ and the time on the line, the failures counted in the heading", async () => {
	const tool = await loadTool();
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.001 } };
	const r = child("worker", "Ship it", "completed", 60_000);
	applyEvent(r, { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "src/a.ts" } } as never);
	applyEvent(r, { type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [] }, isError: false } as never);
	applyEvent(r, { type: "tool_execution_start", toolCallId: "c2", toolName: "bash", args: { command: "npm test" } } as never);
	applyEvent(r, { type: "tool_execution_end", toolCallId: "c2", toolName: "bash", result: { content: [] }, isError: true } as never);
	r.calls[0].durationMs = 320;
	r.calls[1].durationMs = 12_400;
	applyEvent(
		r,
		{
			type: "message_end",
			message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/a.ts" } }, { type: "toolCall", id: "c2", name: "bash", arguments: { command: "npm test" } }], usage },
		} as never,
	);
	// A call the stream never showed — an older session's details: as before, no mark, no time.
	applyEvent(r, { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "grep", arguments: { pattern: "TODO" } }], usage } } as never);
	const other = child("explorer", "Map it", "completed", 60_000);
	applyEvent(other, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Mapped." }], usage } } as never);
	const details = { mode: "parallel", results: [other, r], isError: false };

	const expanded = report(tool, { content: [], details }, true);
	const at = expanded.indexOf("─── worker ✓ · 1 call failed");
	assert.ok(at > 0, `the failures counted in the heading: ${expanded.join(" | ")}`);
	assert.equal(expanded[at + 1], "Task: Ship it");
	assert.equal(expanded[at + 2], "→ read src/a.ts · 0.3s", "a call that went well, with its time");
	assert.equal(expanded[at + 3], "→ ✗ $ npm test · 12s", "one that did not, marked in the line");
	assert.equal(expanded[at + 4], "→ grep /TODO/ in .", "a call the stream never showed: as before");
	assert.ok(expanded.includes("─── explorer ✓"), "no count on a child whose calls all went well");

	const collapsed = report(tool, { content: [], details }, false);
	assert.ok(collapsed.includes("─── worker ✓ · 1 call failed") && collapsed.includes("→ ✗ $ npm test · 12s"), "the collapsed section too");
});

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
