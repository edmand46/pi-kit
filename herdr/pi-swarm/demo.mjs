#!/usr/bin/env node
// A pretend subagent run, for poking at the Herdr widget without a model:
// three dummy core terminals that print a fake digest, a run state with a plan
// and children in every state, updated every couple of seconds, ended after
// the given duration (default 120 s). Ctrl-C ends it at once.
//
//   npm run swarm:demo -- 60
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { newRunId, pruneRunStates, writeRunState } from "../../extensions/subagent/state-file.ts";

const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const durationMs = Number(process.argv[2] ?? 120) * 1000;
const hc = process.env.HC ?? "hc";

const PLAN = {
	path: ".pikit/plans/demo.md",
	title: "Demo plan",
	status: "approved",
	tasks: [
		{ n: 1, title: "Add .ts extensions to bottom's imports", files: ["extensions/bottom/*.ts"], agent: "worker", dependsOn: [], acceptance: "npm run check clean" },
		{ n: 2, title: "Rewrite the status line", files: ["extensions/bottom/render.ts"], agent: "solver", dependsOn: [1], acceptance: "snapshot matches" },
		{ n: 3, title: "Idle compaction after a run", files: ["extensions/idle-compact.ts"], agent: "solver", dependsOn: [], acceptance: "test passes" },
		{ n: 4, title: "Doom-loop reminder cap", files: ["extensions/glm/doom-loop.ts"], agent: "worker", dependsOn: [3], acceptance: "3 per run" },
		{ n: 5, title: "Ship to GitHub and npm", files: ["README.md"], agent: "worker", dependsOn: [1, 2], acceptance: "release ok" },
		{ n: 6, title: "Documentation pass", files: ["docs/*.md"], agent: "worker", dependsOn: [4, 5], acceptance: "links resolve" },
	],
};
const CALLS = ["read src/a.ts", "edit src/b.ts +12 −3", "bash npm test", "grep TODO in src", "find *.ts", "ls extensions"];
const now = () => Date.now();
const started = now() - 80_000;

function terminal(name, seed) {
	const script = `i=0; while true; do i=$((i+1)); echo "● read src/file$((i % 7)).ts"; sleep 1; echo "✓ read src/file$((i % 7)).ts · $((12 + i % 90))ms"; echo "Working on part $i of the task…"; sleep 2; done`;
	const out = spawnSync(hc, ["run", "--json", "--bg", "--no-notify", "--name", name, "--", "sh", "-c", script], { encoding: "utf8" });
	const line = out.stdout.split("\n").find((l) => l.trim().startsWith("{"));
	return line ? JSON.parse(line).address : null;
}

const runId = newRunId();
const names = [1, 2, 3].map((n) => `pi-explorer-${n}-${runId}`.slice(0, 32));
const addresses = names.map((name, i) => terminal(name, i));
pruneRunStates(agentDir);

const usage = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0, cost: Math.round(input * 1.4 + output * 4) / 1e6, turns: 0 });
const children = [
	{ index: 1, agent: "worker", task: "### Task 1 — Add .ts extensions to bottom's imports", taskRow: 1, status: "completed", terminal: addresses[0], model: "glm-5.4", thinking: "high", startedAt: started, endedAt: started + 65_000, calls: 5, finalText: "Done. The row's acceptance check passes.", usage: usage(9200, 2100) },
	{ index: 2, agent: "solver", task: "### Task 2 — Rewrite the status line", taskRow: 2, status: "running", terminal: addresses[1], model: "glm-5.4", thinking: "high", startedAt: started + 40_000, calls: 3, lastCall: { name: "edit", summary: CALLS[1], status: "running" }, lastText: "The status line now reads", usage: usage(4100, 900) },
	{ index: 3, agent: "solver", task: "### Task 3 — Idle compaction after a run", taskRow: 3, status: "completed", terminal: addresses[2], model: "glm-5.4", thinking: "high", startedAt: started, endedAt: started + 48_000, calls: 7, finalText: "Done.", usage: usage(15300, 3200) },
	{ index: 4, agent: "worker", task: "### Task 4 — Doom-loop reminder cap", taskRow: 4, status: "running", terminal: addresses[0], model: "glm-5.4", thinking: "low", startedAt: started + 70_000, calls: 1, lastCall: { name: "read", summary: CALLS[0], status: "ok" }, usage: usage(1200, 80) },
	{ index: 5, agent: "worker", task: "### Task 5 — Ship to GitHub and npm", taskRow: 5, status: "pending", terminal: null, model: "glm-5.4", thinking: "low", calls: 0, usage: usage(0, 0) },
];
const state = { version: 1, runId, parentSession: "demo", parentTerminal: process.env.HC_TERMINAL_ID ?? null, mode: "parallel", cwd: process.cwd(), startedAt: started, plan: PLAN, todos: [{ id: "1", text: "grill the plan", status: "completed" }, { id: "2", text: "run the pool", status: "in_progress" }, { id: "3", text: "review", status: "pending" }], children };

function tick(i) {
	for (const child of children) {
		if (child.status !== "running") continue;
		child.calls += 1;
		const call = CALLS[(i + child.index) % CALLS.length];
		child.lastCall = { name: call.split(" ")[0], summary: call, status: i % 3 === 0 ? "running" : "ok" };
		child.usage = usage(child.usage.input + 400, child.usage.output + 120);
	}
	writeRunState(agentDir, state);
}

async function end() {
	for (const child of children) {
		if (child.status === "running") {
			child.status = "completed";
			child.endedAt = now();
			child.finalText = "Done.";
			delete child.lastCall;
		}
	}
	state.endedAt = now();
	writeRunState(agentDir, state);
	// The loops never exit by themselves: end them, then the terminals can go.
	for (const address of addresses) if (address) spawnSync(hc, ["kill", address]);
	await new Promise((resolve) => setTimeout(resolve, 1500));
	for (const address of addresses) if (address) spawnSync(hc, ["rm", address]);
	console.log(`demo run ${runId} ended`);
	process.exit(0);
}
process.on("SIGINT", () => void end());
process.on("SIGTERM", () => void end());

writeRunState(agentDir, state);
console.log(`demo run ${runId}: ${addresses.filter(Boolean).length} terminals (${addresses.join(", ")}), ${durationMs / 1000}s — the sidebar list under Agents; Ctrl-C to end`);
let i = 0;
const timer = setInterval(() => {
	i += 1;
	if (now() - started - 80_000 > durationMs) {
		clearInterval(timer);
		void end();
		return;
	}
	tick(i);
}, 2500);
