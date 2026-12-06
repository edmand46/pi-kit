/**
 * Herdr integration: detection, the `hc run` command line, the stream tailing
 * and the run's state file. The real `hc run` path runs only with
 * `PIKIT_TEST_HERDR=1` and a core on this machine, since it makes terminals.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyEvent, createRunningResult, launchHerdr } from "../../extensions/subagent/child.ts";
import { buildHerdrArgv, findHc, hcName, hcNames, hcTitleName, herdrKeep, herdrMode, isHerdrTerminal, parseHcGet, parseHcRun, parsePlan, programStatus, slug, summarizeCall, taskRowOf } from "../../extensions/subagent/herdr.ts";
import { newRunId, pruneRunStates, type RunState, RunWriter, runStatePath, writeRunState } from "../../extensions/subagent/state-file.ts";
import { startMockZai } from "../helpers/mock-zai-server.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PREVIEW = join(PACKAGE_ROOT, "extensions", "subagent", "preview.mjs");

function withEnv<T>(env: Record<string, string | undefined>, run: () => T): T {
	const saved: Record<string, string | undefined> = {};
	for (const key of Object.keys(env)) saved[key] = process.env[key];
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return run();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

test("children run as Herdr terminals only inside a Herdr terminal with hc on the PATH, unless turned off", () => {
	const bin = mkdtempSync(join(tmpdir(), "pi-kit-hc-"));
	const hc = join(bin, "hc");
	writeFileSync(hc, "#!/bin/sh\nexit 0\n");
	chmodSync(hc, 0o755);
	const fresh = findHc as { cached?: string };
	fresh.cached = undefined;
	assert.equal(isHerdrTerminal({ PATH: "" }), false);
	assert.equal(isHerdrTerminal({ PATH: "", HC_TERMINAL_ID: "t17j" }), true);
	assert.deepEqual(herdrMode({ PATH: bin, HC_TERMINAL_ID: "t17j" }), { hc, parentTerminal: "t17j" });
	assert.equal(herdrMode({ PATH: bin }), undefined, "no Herdr terminal");
	fresh.cached = "";
	assert.equal(herdrMode({ PATH: tmpdir(), HC_TERMINAL_ID: "t17j" }), undefined, "no hc");
	fresh.cached = undefined;
	assert.equal(herdrMode({ PATH: bin, HC_TERMINAL_ID: "t17j", PIKIT_SUBAGENT_HERDR: "0" }), undefined, "turned off");
});

test("hcName: a live-terminal name hc accepts, unique per child, under 32 characters", () => {
	const runId = newRunId();
	assert.equal(hcName("worker", 1, runId), `pi-worker-1-${runId}`);
	assert.match(hcName("My Agent/with odd chars", 12, runId), /^[a-z0-9_-]{1,32}$/);
	assert.ok(hcName("explorer", 3, runId).length <= 32);
});

test("hcNames: a child is named after its agent and its task's title, unique among them and the live terminals", () => {
	const runId = newRunId();
	assert.equal(hcTitleName("explorer", "Rewrite the status line", 1, runId), "explorer-rewrite-the-status-line");
	assert.equal(hcTitleName("worker", "### Task 3 — Ship to GitHub and npm!", 3, runId), "worker-ship-to-github-and-npm", "a heading and a Task N prefix are markup");
	assert.equal(hcTitleName("solver", "", 2, runId), `pi-solver-2-${runId}`, "no title: the plain name");
	assert.ok(hcTitleName("worker", "a very long task title that goes on and on and on and on", 1, runId).length <= 32);
	assert.equal(slug("Élan vital — ça va?"), "elan-vital-ca-va");
	const names = hcNames([
		{ agent: "explorer", title: "List the files" },
		{ agent: "explorer", title: "List the files" },
		{ agent: "worker", title: "Ship it" },
	], ["worker-ship-it"]);
	assert.deepEqual(names, ["explorer-list-the-files", "explorer-list-the-files-2", "worker-ship-it-3"], "a twin gets its index, a live name gets the next free number");
	assert.ok(names.every((name) => /^[a-z0-9_-]{1,32}$/.test(name)), "every name is one hc accepts");
});

test("herdrKeep: settings win over the default, the env over settings, unknown values fall back", () => {
	assert.equal(herdrKeep({}), "until-end");
	assert.equal(herdrKeep({ subagent: { herdr: { keep: "always" } } }), "always");
	assert.equal(herdrKeep({ subagent: { herdr: { keep: "never" } } }, {}), "never");
	assert.equal(herdrKeep({ subagent: { herdr: { keep: "sometimes" } } }, {}), "until-end");
	assert.equal(herdrKeep({ subagent: { herdr: { keep: "always" } } }, { PIKIT_SUBAGENT_KEEP: "never" }), "never");
});

test("programStatus: OSC 7501 as pi reports it, working on the message", () => {
	const seq = programStatus("2/4 done · 1 working");
	assert.ok(seq.startsWith("\x1b]7501;state=working:app=pi:msg=") && seq.endsWith("\x1b\\"));
	assert.equal(Buffer.from(seq.slice(seq.indexOf("msg=") + 4, -2), "base64").toString("utf8"), "2/4 done · 1 working");
});

test("buildHerdrArgv: a background, unannounced core terminal that pipes pi through tee and the digest", () => {
	const argv = buildHerdrArgv({
		hc: "/usr/local/bin/hc",
		name: "pi-worker-1-abc",
		cwd: "/work",
		agent: "worker",
		runId: "abc",
		piInvocation: { command: "/bin/node", args: ["/pi/cli.js", "--mode", "json", "-p", "hello world"] },
		eventsPath: "/tmp/ev/child-1-abc.jsonl",
		previewPath: "/kit/preview.mjs",
		nodePath: "/bin/node",
		env: { PI_CODING_AGENT_DIR: "/agent" },
	});
	assert.deepEqual(argv.slice(0, 2), ["/usr/local/bin/hc", "run"]);
	for (const flag of ["--json", "--bg", "--no-notify"]) assert.ok(argv.includes(flag), flag);
	assert.deepEqual(argv.slice(argv.indexOf("--name"), argv.indexOf("--name") + 2), ["--name", "pi-worker-1-abc"]);
	assert.ok(argv.includes("herdr.agent=worker") && argv.includes("herdr.run=abc"));
	assert.ok(!argv.includes("herdr.task=1") && !argv.includes("--rm"), "no plan row and kept: no task label, no --rm");
	const labeled = buildHerdrArgv({
		hc: "/usr/local/bin/hc",
		name: "explorer-list-the-files",
		cwd: "/work",
		agent: "explorer",
		runId: "abc",
		taskRow: 2,
		rm: true,
		piInvocation: { command: "/bin/node", args: [] },
		eventsPath: "/tmp/ev/child-2-abc.jsonl",
		previewPath: "/kit/preview.mjs",
		nodePath: "/bin/node",
		env: {},
	});
	assert.ok(labeled.includes("herdr.task=2"), "the plan row is a label");
	assert.ok(labeled.indexOf("--rm") < labeled.indexOf("--"), "--rm belongs to hc run, before the command");
	const env = argv.slice(argv.indexOf("--") + 1);
	assert.equal(env[0], "env");
	for (const assignment of ["PIKIT_SUBAGENT=1", "PIKIT_EVENTS=/tmp/ev/child-1-abc.jsonl", "PIKIT_PREVIEW=/kit/preview.mjs", "PIKIT_NODE=/bin/node", "PI_CODING_AGENT_DIR=/agent"]) assert.ok(env.includes(assignment), assignment);
	const script = env[env.indexOf("-c") + 1];
	assert.match(script, /set -o pipefail; "\$@" 2>&1 \| tee "\$PIKIT_EVENTS" \| "\$PIKIT_NODE" "\$PIKIT_PREVIEW"/);
	assert.deepEqual(env.slice(env.indexOf("pi-subagent") + 1), ["/bin/node", "/pi/cli.js", "--mode", "json", "-p", "hello world"], "the invocation is passed through as arguments, never re-parsed by a shell");
});

test("parseHcRun and parseHcGet read hc's JSON lines", () => {
	assert.deepEqual(parseHcRun('{"address":"t17m","state":"live","wait":{"ended":false}}\n'), { address: "t17m" });
	assert.deepEqual(parseHcRun('noise\n{"address":"t17m"}\n'), { address: "t17m" });
	assert.deepEqual(parseHcRun('{"error":"name taken"}'), { error: "name taken" });
	assert.equal("address" in parseHcRun("hc: core not running"), false);
	assert.deepEqual(parseHcGet('{"address":"t17k","state":"finished","exit_code":0,"status":null}'), { state: "finished", exit_code: 0, status: null, title: undefined });
	assert.equal(parseHcGet("<html>"), undefined);
});

test("summarizeCall names the tool and what it targets", () => {
	assert.equal(summarizeCall("read", { path: "src/a.ts", offset: 3 }), "read src/a.ts");
	assert.equal(summarizeCall("bash", { command: "npm test 2>&1 | head" }), "bash npm test 2>&1 | head");
	assert.equal(summarizeCall("grep", { pattern: "TODO", path: "src" }), "grep TODO");
	assert.equal(summarizeCall("todo", { tasks: [] }), "todo");
	assert.equal(summarizeCall("write", { path: "x".repeat(80) }), `write ${"x".repeat(59)}…`);
});

const PLAN = `---
status: approved
---

# YoEngine plan

Intro text.

| # | Task | Files | Agent | Depends on | Acceptance |
| --- | --- | --- | --- | --- | --- |
| 1 | Add .ts extensions | extensions/bottom/*.ts | worker | — | \`npm run check\` clean |
| 2 | Rewrite the status line | extensions/bottom/render.ts, state.ts | solver | 1 | snapshot matches |
| 3 | Ship it | README.md | worker | 1, 2 | readme ok |

### Task 1 — Add .ts extensions
Spec body.
`;

test("parsePlan reads the Tasks table with its dependencies; taskRowOf finds the row a task text implements", () => {
	const plan = parsePlan(PLAN, ".pikit/plans/yoengine.md");
	assert.equal(plan.title, "YoEngine plan");
	assert.equal(plan.status, "approved");
	assert.deepEqual(plan.tasks, [
		{ n: 1, title: "Add .ts extensions", files: ["extensions/bottom/*.ts"], agent: "worker", dependsOn: [], acceptance: "npm run check clean" },
		{ n: 2, title: "Rewrite the status line", files: ["extensions/bottom/render.ts", "state.ts"], agent: "solver", dependsOn: [1], acceptance: "snapshot matches" },
		{ n: 3, title: "Ship it", files: ["README.md"], agent: "worker", dependsOn: [1, 2], acceptance: "readme ok" },
	]);
	assert.equal(parsePlan("no table here", "x.md").tasks.length, 0);
	assert.equal(taskRowOf("### Task 3 — Ship it\n\nDo it."), 3);
	assert.equal(taskRowOf("#### Task 12: name"), 12);
	assert.equal(taskRowOf("just a task"), undefined);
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

function runState(overrides: Partial<RunState> = {}): RunState {
	return { version: 1, runId: "abc", parentSession: "s", parentTerminal: "t17j", mode: "parallel", cwd: "/work", startedAt: 1_000, children: [], ...overrides };
}

test("the run's state file: written atomically, pruned after a day, never while live", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-runstate-"));
	const now = 1_000 + 25 * 60 * 60 * 1000;
	const path = writeRunState(agentDir, runState({ startedAt: now - 3_600_000 }));
	assert.equal(path, runStatePath(agentDir, "abc"));
	assert.equal(readdirSync(join(agentDir, "subagents")).filter((name) => name.endsWith(".json")).length, 1);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).children, []);
	writeFileSync(join(agentDir, "subagents", "old.json"), JSON.stringify(runState({ runId: "old", endedAt: 1_000 })));
	mkdirSync(join(agentDir, "subrooms"));
	writeFileSync(join(agentDir, "subrooms", "x"), "x");
	writeFileSync(join(agentDir, "subagents", "stale.json"), JSON.stringify(runState({ runId: "stale", startedAt: 1_000 })));
	writeFileSync(join(agentDir, "subagents", "junk.json"), "{ nope");
	writeFileSync(join(agentDir, "subagents", "notes.txt"), "keep");
	assert.equal(pruneRunStates(agentDir, now), 3, "an old finished run, a stale live one and a junk file go");
	assert.deepEqual(readdirSync(join(agentDir, "subagents")).sort(), ["abc.json", "notes.txt"]);
	assert.equal(existsSync(join(agentDir, "subrooms", "x")), true, "only the run states directory is touched");
	rmSync(agentDir, { recursive: true, force: true });
});

test("RunWriter writes at most every interval and always at the end", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-runwriter-"));
	const writer = new RunWriter(agentDir, runState(), 20);
	writer.update((state) => {
		state.children.push({ index: 1, agent: "worker", task: "t", status: "running", terminal: null, calls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } });
	});
	assert.equal(existsSync(runStatePath(agentDir, "abc")), false, "not yet");
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal(JSON.parse(readFileSync(runStatePath(agentDir, "abc"), "utf8")).children.length, 1);
	writer.update((state) => {
		state.mode = "chain";
	});
	writer.end();
	const final = JSON.parse(readFileSync(runStatePath(agentDir, "abc"), "utf8")) as RunState;
	assert.equal(final.mode, "chain");
	assert.equal(typeof final.endedAt, "number");
	rmSync(agentDir, { recursive: true, force: true });
});

test("preview.mjs turns the child's stream into the digest on its terminal", () => {
	const events = [
		{ type: "message_end", message: { role: "user", content: "### Task 3 — Ship it\n\nDo it.", timestamp: 0 } },
		{ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "README.md" } },
		{ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false },
		{ type: "tool_execution_start", toolCallId: "c2", toolName: "bash", args: { command: "npm test" } },
		{ type: "tool_execution_end", toolCallId: "c2", toolName: "bash", result: { content: [{ type: "text", text: "Error: exit code 1" }] }, isError: true },
		{ type: "message_update", usage: {}, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Shipping" } },
		{ type: "message_update", usage: {}, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " it." } },
		{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Shipping it." }] } },
		{ type: "agent_settled", aborted: false },
		{ type: "not_json" },
	];
	const result = spawnSync(process.execPath, [PREVIEW], { input: events.map((event) => JSON.stringify(event)).join("\n") + "\n", encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	const lines = result.stdout.split("\n").filter(Boolean);
	assert.equal(lines[0], "task  Task 3 — Ship it");
	assert.equal(lines[1], "● read README.md");
	assert.match(lines[2], /^✓ read README.md · \d+ms$/);
	assert.equal(lines[3], "● bash npm test");
	assert.match(lines[4], /^✗ bash npm test · \d+(\.\d+)?(ms|s) · Error: exit code 1$/);
	assert.equal(lines[5], "Shipping it.");
	assert.match(lines[6], /^── done · 2 calls · /);
});

test("integration: a Herdr child runs as a core terminal, its digest on screen and its result back", { timeout: 90_000 }, async (t) => {
	if (process.env.PIKIT_TEST_HERDR !== "1" || !findHc()) {
		t.skip("set PIKIT_TEST_HERDR=1 with a Herdr core running to make real terminals");
		return;
	}
	const hc = findHc()!;
	const server = await startMockZai([{ text: "", toolCalls: [{ name: "read", arguments: { path: "notes.txt" } }] }, { text: "done: found it" }]);
	const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-herdr-"));
	const work = mkdtempSync(join(tmpdir(), "pi-kit-herdr-work-"));
	writeFileSync(join(work, "notes.txt"), "a note\n");
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { zai: { baseUrl: `${server.url}/api/coding/paas/v4` } } }));
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ zai: { type: "api_key", key: "mock-key" } }));
	const eventsDir = mkdtempSync(join(tmpdir(), "pi-kit-herdr-events-"));
	const runId = newRunId();
	const result = createRunningResult("explorer", "look around");
	const updates: number[] = [];
	try {
		const launch = launchHerdr(
			result,
			// The core spawns children with the login shell's environment, real keys included: the model and the key are pinned to the mock.
			{ command: "pi", args: ["--mode", "json", "-p", "--no-session", "--no-mcp", "--model", "zai/glm-5.4", "--api-key", "mock-key", "read notes.txt and tell me"] },
			work,
			"explorer",
			{ herdr: { hc, parentTerminal: process.env.HC_TERMINAL_ID ?? "test" }, runId, index: 1, eventsDir, previewPath: PREVIEW, nodePath: process.execPath, env: { PI_CODING_AGENT_DIR: agentDir } },
			undefined,
			() => updates.push(1),
		);
		const outcome = await launch.outcome;
		assert.ok(outcome, "hc started the child");
		assert.equal(outcome?.code, 0, result.stderr);
		assert.match(result.terminal ?? "", /^t[0-9a-z]+$/, "a core terminal shows the child");
		assert.ok(result.messages.some((message) => message.role === "assistant" && message.content.some((part) => part.type === "text" && part.text === "done: found it")), "the final message came back through the file");
		assert.equal(result.calls.length, 1);
		assert.equal(result.calls[0].summary, "read notes.txt");
		assert.ok(updates.length >= 3, `the stream was tailed (${updates.length} updates)`);
		const screen = spawnSync(hc, ["read", result.terminal!, "--lines", "40"], { encoding: "utf8" }).stdout;
		assert.match(screen, /task  read notes.txt and tell me/, "the digest header is on the terminal");
		assert.match(screen, /● read notes\.txt/);
		assert.match(screen, /✓ read notes\.txt/);
		assert.match(screen, /── done · 1 calls · /);
	} finally {
		if (result.terminal) spawnSync(hc, ["rm", result.terminal!]);
		rmSync(eventsDir, { recursive: true, force: true });
		rmSync(agentDir, { recursive: true, force: true });
		await server.close();
	}
});
