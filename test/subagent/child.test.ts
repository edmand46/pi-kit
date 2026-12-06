/**
 * A child's live view: what a tool call targets, the plan row a task
 * implements, and how the child's event stream updates its result.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEvent, createRunningResult } from "../../extensions/subagent/child.ts";
import { summarizeCall, taskRowOf, taskTitle, taskTitles } from "../../extensions/subagent/task.ts";

test("summarizeCall names the tool and what it targets", () => {
	assert.equal(summarizeCall("read", { path: "src/a.ts", offset: 3 }), "read src/a.ts");
	assert.equal(summarizeCall("bash", { command: "npm test 2>&1 | head" }), "bash npm test 2>&1 | head");
	assert.equal(summarizeCall("grep", { pattern: "TODO", path: "src" }), "grep TODO");
	assert.equal(summarizeCall("todo", { tasks: [] }), "todo");
	assert.equal(summarizeCall("write", { path: "x".repeat(80) }), `write ${"x".repeat(59)}…`);
});

test("taskRowOf finds the plan row a task text implements; taskTitle its heading or first line", () => {
	assert.equal(taskRowOf("### Task 3 — Ship it\n\nDo it."), 3);
	assert.equal(taskRowOf("#### Task 12: name"), 12);
	assert.equal(taskRowOf("just a task"), undefined);
	assert.equal(taskTitle("### Task 2 — Rewrite the status line\n\nBody."), "Task 2 — Rewrite the status line");
	assert.equal(taskTitle("just one line\nmore"), "just one line");
});

test("taskTitles: siblings that share a first line read apart by the first item of the list that follows; numbered when even that is the same", () => {
	const preamble = "Answer each question from the code, with path:line evidence.";
	const titles = taskTitles([`${preamble}\n1. Where is the gate read?\n2. Who calls it?`, `${preamble}\n1. What does the footer show?`, "Map the modules", `${preamble}\n- the router\n- the lanes`]);
	assert.deepEqual(titles, ["1. Where is the gate read?", "1. What does the footer show?", "Map the modules", "- the router"]);
	assert.deepEqual(taskTitles(["Review it", "Review it", "Review it"]), ["Review it", "Review it (2)", "Review it (3)"], "no list to tell them apart: numbered");
	assert.deepEqual(taskTitles(["### Task 1 — One", "### Task 2 — Two"]), ["Task 1 — One", "Task 2 — Two"], "distinct headings stay as they are");
});

test("applyEvent: messages and usage as before, plus the live tool calls with their outcome and time", () => {
	const result = createRunningResult("explorer", "look around");
	applyEvent(result, { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "src/a.ts" } } as never);
	assert.equal(result.calls.length, 1);
	assert.equal(result.lastCall?.summary, "read src/a.ts");
	assert.equal(result.lastCall?.status, "running");
	applyEvent(result, { type: "tool_execution_start", toolCallId: "c2", toolName: "bash", args: { command: "ls" } } as never);
	applyEvent(result, { type: "tool_execution_end", toolCallId: "c2", toolName: "bash", result: { content: [] }, isError: true } as never);
	assert.equal(result.calls[1].status, "error");
	assert.equal(result.calls[0].status, "running", "the first call is still out");
	applyEvent(result, { type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [] }, isError: false } as never);
	assert.equal(result.calls[0].status, "ok");
	assert.equal(typeof result.calls[0].durationMs, "number");
	const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } };
	applyEvent(result, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Found it in src/a.ts" }], usage, model: "glm-5.4", provider: "zai", stopReason: "stop" } } as never);
	assert.equal(result.usage.turns, 1);
	assert.equal(result.usage.cost, 0.01);
	assert.equal(result.model, "glm-5.4");
	assert.equal(result.lastText, "Found it in src/a.ts");
	applyEvent(result, { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } } as never);
	assert.equal(result.messages.length, 1, "other events change nothing");
});

test("applyEvent: two calls of one name end by their id, not by the name; the row keeps the call still out", () => {
	const result = createRunningResult("worker", "fix both");
	applyEvent(result, { type: "tool_execution_start", toolCallId: "a", toolName: "edit", args: { path: "src/a.ts" } } as never);
	applyEvent(result, { type: "tool_execution_start", toolCallId: "b", toolName: "edit", args: { path: "src/b.ts" } } as never);
	assert.deepEqual(
		result.calls.map((c) => c.summary),
		["edit src/a.ts", "edit src/b.ts"],
	);
	// The first one out fails while the second is still running.
	applyEvent(result, { type: "tool_execution_end", toolCallId: "a", toolName: "edit", result: { content: [] }, isError: true } as never);
	assert.deepEqual(
		result.calls.map((c) => c.status),
		["error", "running"],
		"the failure lands on a, not on the last edit started",
	);
	assert.equal(result.lastCall?.toolCallId, "b", "the row still shows the call that is out");
	applyEvent(result, { type: "tool_execution_end", toolCallId: "b", toolName: "edit", result: { content: [] }, isError: false } as never);
	assert.deepEqual(
		result.calls.map((c) => c.status),
		["error", "ok"],
	);
	assert.equal(result.lastCall?.toolCallId, "b", "nothing out: the last to finish stays on the row");
	// An end for a call never seen — shifted out, or not ours — changes nothing.
	applyEvent(result, { type: "tool_execution_end", toolCallId: "zzz", toolName: "edit", result: { content: [] }, isError: true } as never);
	assert.deepEqual(
		result.calls.map((c) => c.status),
		["error", "ok"],
	);
});
