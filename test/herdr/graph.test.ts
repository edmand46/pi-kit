/**
 * The pi-swarm mod's graph, as data: nodes and edges from a run state, the
 * statuses derived from children and dependencies, and the two layouts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CARD_H, CARD_W, activityOf, edgeCurve, elapsed, factsOf, graphOf, isLive, layout, runStats, statusView, tokens } from "../../herdr/pi-swarm/graph.js";

const NOW = 10_000_000;

function child(index: number, agent: string, task: string, status: string, extra: Record<string, unknown> = {}) {
	const row = Number(/Task (\d+)/.exec(task)?.[1] ?? 0) || undefined;
	return {
		index,
		agent,
		task,
		taskRow: row,
		status,
		terminal: status === "pending" ? null : `t17${index}`,
		model: "glm-5.4",
		startedAt: NOW - 60_000,
		endedAt: status === "running" || status === "pending" ? undefined : NOW - 1000,
		calls: 3,
		lastCall: status === "running" ? { name: "edit", summary: "edit src/x.ts", status: "running" } : undefined,
		finalText: status === "completed" ? "Done.\nMore." : undefined,
		usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 3 },
		...extra,
	};
}

const PLAN = {
	path: ".pikit/plans/x.md",
	title: "X plan",
	status: "approved",
	tasks: [
		{ n: 1, title: "First", files: [], agent: "worker", dependsOn: [], acceptance: "a" },
		{ n: 2, title: "Second", files: [], agent: "solver", dependsOn: [1], acceptance: "b" },
		{ n: 3, title: "Third", files: [], agent: "worker", dependsOn: [1, 2], acceptance: "c" },
	],
};

test("with a plan the nodes are its tasks; statuses come from the child on the row, else from the dependencies", () => {
	const run = { mode: "parallel", children: [child(1, "worker", "### Task 1 — First", "completed"), child(2, "solver", "### Task 2 — Second\n\nbody", "running")], plan: PLAN };
	const graph = graphOf(run as never);
	assert.deepEqual(graph.nodes.map((node) => node.id), ["task-1", "task-2", "task-3"]);
	assert.deepEqual(graph.edges.map((edge) => `${edge.from}>${edge.to}`), ["task-1>task-2", "task-1>task-3", "task-2>task-3"]);
	assert.deepEqual(graph.nodes.map((node) => node.status), ["done", "running", "blocked"]);
	assert.equal(graph.edges[0].active, true, "a done task feeding a running one is an active edge");
	assert.equal(graph.edges[1].settled, true, "a done task feeding a blocked one is settled, not waiting on it");
	assert.equal(graph.edges[2].waiting, true, "a running task feeding a blocked one: the blocked one waits");
	assert.equal(graph.nodes[1].child?.lastCall?.summary, "edit src/x.ts");
});

test("without a plan the children hang under a root: a fan, or a line for a chain", () => {
	const fan = graphOf({ mode: "parallel", children: [child(1, "explorer", "look", "completed"), child(2, "explorer", "look again", "running")] } as never);
	assert.deepEqual(fan.nodes.map((node) => node.kind), ["root", "child", "child"]);
	assert.deepEqual(fan.edges.map((edge) => `${edge.from}>${edge.to}`), ["root>child-0", "root>child-1"]);
	assert.equal(fan.nodes[0].status, "running");
	const chain = graphOf({ mode: "chain", children: [child(1, "explorer", "a", "completed"), child(2, "explorer", "b", "pending")] } as never);
	assert.deepEqual(chain.edges.map((edge) => `${edge.from}>${edge.to}`), ["root>child-0", "child-0>child-1"]);
	assert.equal(chain.nodes[2].status, "pending");
});

test("a failed dependency blocks the row; a row whose dependencies are done is ready", () => {
	const run = { mode: "single", children: [child(1, "worker", "### Task 1 — First", "failed", { error: "exit 2" })], plan: PLAN };
	const graph = graphOf(run as never);
	assert.equal(graph.nodes[1].status, "blocked", "a failed dependency blocks");
	assert.equal(graph.nodes[2].status, "blocked");
	const ok = graphOf({ mode: "single", children: [child(1, "worker", "### Task 1 — First", "completed"), child(2, "solver", "### Task 2 — Second", "completed")], plan: PLAN } as never);
	assert.equal(ok.nodes[2].status, "ready");
});

test("runStats counts and sums; isLive follows the children and the end", () => {
	const run = { startedAt: NOW - 5000, children: [child(1, "a", "t", "completed"), child(2, "b", "t", "running"), child(3, "c", "t", "pending"), child(4, "d", "t", "failed")] };
	const stats = runStats(run as never, NOW);
	assert.deepEqual([stats.working, stats.done, stats.pending, stats.failed, stats.calls, stats.tokens, stats.cost], [1, 1, 1, 1, 12, 6000, 0.04]);
	assert.equal(isLive(run as never, NOW), true);
	assert.equal(isLive({ ...run, endedAt: NOW } as never, NOW), false);
	assert.equal(isLive({ ...run, children: [child(1, "a", "t", "completed")] } as never, NOW), false);
});

test("layouts: depth becomes a column, or a row with cards that narrow to the panel", () => {
	const run = { mode: "single", children: [], plan: PLAN };
	const graph = graphOf(run as never);
	const horizontal = layout(graph);
	assert.ok(horizontal.pos.get("task-2")!.x > horizontal.pos.get("task-1")!.x, "deeper tasks sit further right");
	assert.ok(horizontal.pos.get("task-3")!.x > horizontal.pos.get("task-2")!.x);
	assert.equal(horizontal.vertical, false);
	assert.equal(horizontal.cardW, CARD_W);
	const vertical = layout(graph, { vertical: true, width: 340 });
	assert.equal(vertical.vertical, true);
	assert.ok(vertical.pos.get("task-2")!.y > vertical.pos.get("task-1")!.y, "deeper tasks sit lower");
	assert.ok(vertical.pos.get("task-3")!.y > vertical.pos.get("task-2")!.y, "each level its own row");
	const fan = layout(graphOf({ mode: "parallel", children: [child(1, "a", "t", "completed"), child(2, "b", "t", "running"), child(3, "c", "t", "pending")] } as never), { vertical: true, width: 340 });
	assert.ok(fan.pos.get("child-1")!.y > fan.pos.get("child-0")!.y, "340 px fits one card per row, so a level stacks");
	const roomy = layout(graphOf({ mode: "parallel", children: [child(1, "a", "t", "completed"), child(2, "b", "t", "running"), child(3, "c", "t", "pending")] } as never), { vertical: true, width: 700 });
	assert.equal(roomy.pos.get("child-0")!.y, roomy.pos.get("child-1")!.y, "700 px: three side by side, same row");
	assert.ok(roomy.pos.get("child-2")!.x > roomy.pos.get("child-1")!.x);
	assert.equal(fan.cardW, CARD_W, "one card per row keeps full cards");
	assert.ok(fan.width <= 340, `a three-wide fan fits a 340 panel by stacking (${fan.width})`);
	assert.ok(fan.pos.get("child-2")!.y > fan.pos.get("child-0")!.y, "the third card takes a second row");
	const narrow = layout(graphOf({ mode: "parallel", children: [child(1, "a", "t", "completed"), child(2, "b", "t", "running")] } as never), { vertical: true, width: 244 });
	assert.ok(narrow.width <= 244, `in a 244 sidebar the level stacks one per row (${narrow.width})`);
	assert.ok(narrow.pos.get("child-1")!.y > narrow.pos.get("child-0")!.y);
	assert.ok(narrow.cardW >= 140, "cards never get narrower than 140");
	assert.ok(vertical.width <= 340, `fits the panel (${vertical.width})`);
	const wide = layout(graph, { vertical: true, width: 1400 });
	assert.equal(wide.cardW, CARD_W, "a wide panel keeps full cards");
});

test("edge curves leave the source toward the target in either layout; arrow at the target", () => {
	const graph = graphOf({ mode: "chain", children: [child(1, "a", "t", "completed"), child(2, "b", "t", "running")] } as never);
	const horizontal = layout(graph);
	const h = edgeCurve(graph.edges[1], horizontal.pos, horizontal)!;
	assert.equal(h.x1, horizontal.pos.get("child-0")!.x + CARD_W);
	assert.equal(h.y1, horizontal.pos.get("child-0")!.y + CARD_H / 2);
	assert.equal(h.x2, horizontal.pos.get("child-1")!.x);
	const vertical = layout(graph, { vertical: true, width: 340 });
	const v = edgeCurve(graph.edges[1], vertical.pos, vertical)!;
	assert.equal(v.vertical, true);
	assert.equal(v.y1, vertical.pos.get("child-0")!.y + CARD_H);
	assert.equal(v.y2, vertical.pos.get("child-1")!.y);
	assert.equal(edgeCurve({ from: "nope", to: "child-1" } as never, vertical.pos, vertical), null);
});

test("the lines of a card: status names and colors, activity, facts, durations and token counts", () => {
	assert.deepEqual(statusView("running"), { color: "accent", glyph: "run", label: "working" });
	assert.equal(statusView("done").glyph, "done");
	assert.equal(statusView("ready").label, "ready");
	const running = { kind: "task", n: 2, title: "Second", agent: "solver", child: child(2, "solver", "### Task 2 — Second", "running"), children: [] };
	assert.equal(activityOf(running as never, NOW), "edit src/x.ts");
	assert.equal(activityOf({ ...running, child: { ...running.child, lastCall: undefined, lastText: "thinking about it" } } as never, NOW), "thinking about it");
	assert.equal(activityOf({ kind: "task", n: 3, title: "Third", task: PLAN.tasks[2], child: undefined, children: [] } as never, NOW), "c");
	const facts = factsOf(running as never, NOW);
	assert.deepEqual(facts, ["1m 00", "3 calls", "1.5k", "$0.010"]);
	assert.equal(elapsed(0), "0s");
	assert.equal(elapsed(59_000), "59s");
	assert.equal(elapsed(61_000), "1m 01");
	assert.equal(elapsed(3_600_000), "1h 00m");
	assert.equal(tokens(999), "999");
	assert.equal(tokens(1500), "1.5k");
	assert.equal(tokens(12_345), "12k");
	assert.equal(tokens(2_500_000), "2.5M");
});
