/**
 * The live view: a bar per child (full once settled, a block running along
 * it while it works, empty while it waits), the overall share, and the
 * row's facts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRunningResult, type SingleResult } from "../../extensions/subagent/child.ts";
import { applyEvent } from "../../extensions/subagent/child.ts";
import { barCells, costText, elapsedText, finalTextOf, overall, overallCells, rowOf, rowsOf } from "../../extensions/subagent/view.ts";

function child(status: SingleResult["status"], ago: number, now: number): SingleResult {
	const result = createRunningResult("explorer", "### Task 2 — Rewrite the status line\n\nBody.");
	result.status = status;
	result.startedAt = now - ago;
	if (status === "completed" || status === "failed") result.endedAt = now - 1000;
	return result;
}

test("barCells: full once settled, empty while pending, a block moving along it while running", () => {
	assert.equal(barCells("completed", 5000), "########");
	assert.equal(barCells("failed", 5000), "########");
	assert.equal(barCells("pending", 5000), "........");
	assert.equal(barCells("running", 0), ">>>.....");
	assert.equal(barCells("running", 2500), ".....>>>");
	assert.equal(barCells("running", 3500), ".>>>....");
	assert.equal(barCells("running", 4000), "..>>>...", "wraps round");
	assert.equal(barCells("running", 1500, 4), ".>>>", "a narrow bar fits its block");
});

test("elapsedText, costText", () => {
	assert.equal(elapsedText(0), "0s");
	assert.equal(elapsedText(12_400), "12s");
	assert.equal(elapsedText(65_000), "1m 05s");
	assert.equal(costText(0), "");
	assert.equal(costText(0.0124), "$0.012");
});

test("overall and overallCells count the settled share; a run without results is empty", () => {
	const now = 100_000;
	const results = [child("completed", 60_000, now), child("running", 20_000, now), child("pending", 0, now), child("failed", 30_000, now)];
	const share = overall(results, undefined, now);
	assert.deepEqual([share.total, share.done, share.running, share.pending, share.failed], [4, 1, 1, 1, 1]);
	assert.equal(share.fraction, 0.5);
	assert.equal(overallCells(share), "#".repeat(6) + ".".repeat(6));
	assert.equal(share.elapsedMs, 60_000, "from the first start to the last end, or now");
	assert.equal(overall([], undefined, now).total, 0);
	assert.equal(overallCells(overall([], undefined, now)), ".".repeat(12));
});

test("rowsOf: a running row shows its current call, a settled one its report or error, a pending one nothing", () => {
	const now = 100_000;
	const running = child("running", 22_000, now);
	applyEvent(running, { type: "tool_execution_start", toolCallId: "c1", toolName: "edit", args: { path: "src/b.ts" } } as never);
	const done = child("completed", 40_000, now);
	applyEvent(done, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done. The line reads well." }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0.012, cacheRead: 0, cacheWrite: 0, total: 0.012 } } } } as never);
	const failed = child("failed", 9_000, now);
	failed.errorMessage = "exit 1";
	const rows = rowsOf([running, done, child("pending", 0, now), failed], now);
	assert.deepEqual(rows.map((row) => row.color), ["accent", "success", "dim", "error"]);
	assert.deepEqual(rows.map((row) => row.icon), ["◐", "✓", "○", "✗"]);
	assert.equal(rows[0].activity, "edit src/b.ts");
	assert.equal(rows[0].calls, 1);
	assert.equal(rows[0].elapsedMs, 22_000);
	assert.equal(rows[1].activity, "done", "how it ended, in a word; its report follows below");
	assert.equal(rows[1].cost, 0.012);
	assert.equal(rows[2].activity, "pending");
	assert.equal(rows[3].activity, "exit 1");
	assert.equal(rows[0].title, "Task 2 — Rewrite the status line", "a task's heading without its markup");
	assert.equal(rowOf(running, now).cells.length, 8, "a short bar");
});

test("finalTextOf: the last assistant text that says something", () => {
	const result = child("completed", 1000, 100_000);
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	applyEvent(result, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first" }], usage } } as never);
	applyEvent(result, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "" }], usage } } as never);
	applyEvent(result, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "second" }], usage } } as never);
	assert.equal(finalTextOf(result), "second");
	assert.equal(finalTextOf(child("running", 1, 2)), "");
});
