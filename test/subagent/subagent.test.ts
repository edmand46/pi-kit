/**
 * Subagent: the pi invocation of a child, the spec gate, agent discovery with
 * built-ins and overrides, usage records — and the tool end to end: a real
 * `pi` child process answering through the mock Z.ai server, and a worker
 * that refuses to run without an approved spec.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { builtinAgentsDir, discoverAgents, parseAgentFile, resolveAgentModel, resolveRouterModels } from "../../extensions/subagent/agents.ts";
import { DEFAULT_CONFIG } from "../../extensions/glm/config.ts";
import { buildPiArgs, readSpecStatus, settleResult, specGate, usageRecords } from "../../extensions/subagent/index.ts";
import { createMockSession, MOCK_API_KEY } from "../helpers/session.ts";
import { startMockZai, type MockStep } from "../helpers/mock-zai-server.ts";
import { createRunningResult, envForChild } from "../../extensions/subagent/child.ts";

const SUBAGENT_EXTENSION = fileURLToPath(new URL("../../extensions/subagent/index.ts", import.meta.url));

/** A session whose subagent children are real `pi` processes: the catalog from the isolated agent dir, the key from the env. */
const SAVED_KEY = process.env.ZAI_API_KEY;
const SAVED_PI = process.env.PIKIT_PI;
async function realChildren(steps: MockStep[]) {
	const server = await startMockZai(steps);
	const mock = await createMockSession({ server, extensionPaths: [SUBAGENT_EXTENSION], catalog: ["glm-5.4", "glm-5.3-flash"], activeTools: ["subagent"] });
	// The child is a real pi: it reads the catalog from models.json in the isolated agent dir and the key from the env.
	writeFileSync(join(mock.agentDir, "models.json"), JSON.stringify({ providers: { zai: { baseUrl: `${server.url}/api/coding/paas/v4` } } }));
	process.env.ZAI_API_KEY = MOCK_API_KEY;
	process.env.PIKIT_PI = "pi"; // under node --test, argv[1] is this test file, not pi's entry
	return {
		server,
		mock,
		async close() {
			if (SAVED_KEY === undefined) delete process.env.ZAI_API_KEY;
			else process.env.ZAI_API_KEY = SAVED_KEY;
			if (SAVED_PI === undefined) delete process.env.PIKIT_PI;
			else process.env.PIKIT_PI = SAVED_PI;
			mock.dispose();
			await server.close();
		},
	};
}

const SAVED_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
/** Points the agent directory at a fresh temp dir for the rest of a test (user agent files, glm.json). */
const isolate = {
	dir(glmJson?: Record<string, unknown>): string {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-subagent-agent-"));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		if (glmJson) writeFileSync(join(agentDir, "glm.json"), JSON.stringify(glmJson));
		return agentDir;
	},
	restore(): void {
		if (SAVED_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = SAVED_AGENT_DIR;
	},
};
/** Discover against an isolated agent directory, so neither ~/.pi/agent/glm.json nor its agents leak in. */
function discoverIsolated(scope: "user" | "project" | "both" = "user", glmJson?: Record<string, unknown>) {
	isolate.dir(glmJson);
	try {
		return discoverAgents(process.cwd(), scope);
	} finally {
		isolate.restore();
	}
}
const BUILTIN = discoverIsolated().agents;

test("the tool is registered model-only: declared to the model, never callable from a codemode script", async () => {
	let tool: any;
	const pi = new Proxy({} as Record<string, unknown>, { get: (_t, key) => (key === "registerTool" ? (d: any) => (tool = d) : () => () => {}) });
	(await import(SUBAGENT_EXTENSION)).default(pi as never);
	assert.equal(tool.name, "subagent");
	assert.equal(tool.exposure, "model-only", "a script cannot start an agent: the model calls subagent directly");
	assert.doesNotMatch(tool.description, /Codemode/, "the definition carries no script note; pi adds it to script-callable tools at loadout time");
});

test("pi-kit ships explorer, reviewer, worker and solver as built-in agents — explorer and worker fixed on glm-5.3-flash at high, the others on the router's models", () => {
	const byName = new Map(BUILTIN.map((agent) => [agent.name, agent]));
	assert.deepEqual(
		BUILTIN.map((agent) => agent.name).sort(),
		["explorer", "reviewer", "solver", "worker"],
	);
	assert.equal(byName.get("explorer")?.model, "zai/glm-5.3-flash", "fixed, whatever the router says: the A/B pick");
	assert.equal(byName.get("explorer")?.thinking, "high");
	assert.deepEqual(byName.get("explorer")?.requires, [], "explorer needs no spec");
	assert.deepEqual(byName.get("explorer")?.tools, ["read", "grep", "find", "ls", "bash"]);
	assert.equal(byName.get("worker")?.model, "zai/glm-5.3-flash", "fixed too: the code A/B pick");
	assert.equal(byName.get("worker")?.thinking, "high");
	assert.deepEqual(byName.get("worker")?.requires, ["spec"]);
	assert.equal(byName.get("solver")?.model, "zai/glm-5.4");
	assert.equal(byName.get("solver")?.thinking, "high");
	assert.deepEqual(byName.get("solver")?.requires, ["spec"]);
	assert.equal(byName.get("reviewer")?.model, "zai/glm-5.4");
	assert.equal(byName.get("reviewer")?.thinking, "high");
	assert.deepEqual(byName.get("reviewer")?.requires, ["spec"]);
	assert.deepEqual(byName.get("reviewer")?.tools, ["read", "grep", "find", "ls", "bash"]);
	for (const agent of BUILTIN) {
		assert.equal(agent.source, "builtin");
		assert.match(agent.filePath, new RegExp(`^${builtinAgentsDir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`));
		assert.ok(agent.systemPrompt.includes("## Output"), `${agent.name} states its output format`);
	}
});

test("router:flash and router:main follow glm.json; a literal model stays; an unknown router name inherits", () => {
	const router = { main: "other/strong", flash: "other/quick" };
	assert.equal(resolveAgentModel("router:flash", router), "other/quick");
	assert.equal(resolveAgentModel("router:main", router), "other/strong");
	assert.equal(resolveAgentModel("zai/glm-5.4", router), "zai/glm-5.4");
	assert.equal(resolveAgentModel(undefined, router), undefined);
	assert.equal(resolveAgentModel("router:medium", router), undefined);
	assert.deepEqual(resolveRouterModels([{ model: "router:flash" }, { model: "zai/x" }, {}], router), [{ model: "other/quick" }, { model: "zai/x" }, {}]);
	const custom = discoverIsolated("user", { router: { flash: "openrouter/glm-5.3-flash", main: "openrouter/glm-5.4" } }).agents;
	const byName = new Map(custom.map((agent) => [agent.name, agent]));
	assert.equal(byName.get("explorer")?.model, "zai/glm-5.3-flash", "the explorer is fixed, not on the router");
	assert.equal(byName.get("solver")?.model, "openrouter/glm-5.4");
	assert.equal(byName.get("worker")?.model, "zai/glm-5.3-flash", "the worker is fixed, not on the router");
	assert.equal(byName.get("solver")?.model, "openrouter/glm-5.4", "a router agent follows the configured router");
	assert.equal(byName.get("worker")?.thinking, "high", "the thinking level is the agent's own");
	assert.equal(DEFAULT_CONFIG.router.flash, "zai/glm-5.3-flash");
});

test("a file in ~/.pi/agent/agents overrides a built-in of the same name; parseAgentFile reads the pi-kit keys", () => {
	const agent = parseAgentFile(
		'---\nname: worker\ndescription: mine\nmodel: zai/glm-5.4\nthinking: max\ntools: [read, edit]\nrequires: spec\n---\nBody\n',
		"/tmp/worker.md",
		"user",
	);
	assert.deepEqual(agent, {
		name: "worker",
		description: "mine",
		tools: ["read", "edit"],
		model: "zai/glm-5.4",
		thinking: "max",
		requires: ["spec"],
		systemPrompt: "Body",
		source: "user",
		filePath: "/tmp/worker.md",
	});
	assert.equal(parseAgentFile("---\ndescription: no name\n---\nx", "/tmp/x.md", "user"), undefined);
	assert.deepEqual(parseAgentFile("---\nname: a\ndescription: b\nrequires: nope\n---\nx", "/tmp/x.md", "user")?.requires, ["nope"]);

	// createMockSession points PI_CODING_AGENT_DIR at a temp dir; discovery reads it lazily, so a fresh dir works here.
	const agentDir = mkdtempSync(join(tmpdir(), "pi-kit-agents-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		mkdirSync(join(agentDir, "agents"));
		writeFileSync(join(agentDir, "agents", "worker.md"), "---\nname: worker\ndescription: mine\n---\nMine\n");
		const found = discoverAgents(process.cwd(), "user").agents;
		assert.equal(found.find((a) => a.name === "worker")?.source, "user", "the user's file wins");
		assert.equal(found.find((a) => a.name === "solver")?.source, "builtin", "the rest stay built-in");
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
});

test("buildPiArgs: headless, no session, the agent's model and thinking, its tools, no MCP unless it names one", () => {
	const explorer = BUILTIN.find((a) => a.name === "explorer")!;
	assert.deepEqual(buildPiArgs(explorer, { model: "zai/glm-5.4", thinkingLevel: "max" }), [
		"--mode", "json", "-p", "--no-session",
		"--model", "zai/glm-5.3-flash",
		"--thinking", "high",
		"--tools", "read,grep,find,ls,bash",
		"--no-mcp",
	]);
	assert.deepEqual(
		buildPiArgs({ tools: ["read", "mcp__playwright__browser_click"] }, { model: "zai/glm-5.4", thinkingLevel: "max" }),
		["--mode", "json", "-p", "--no-session", "--model", "zai/glm-5.4", "--thinking", "max", "--tools", "read,mcp__playwright__browser_click"],
		"no model of its own: inherits the dispatching model and thinking; MCP tools keep MCP on",
	);
	assert.deepEqual(buildPiArgs({}, {}), ["--mode", "json", "-p", "--no-session"], "nothing to inherit, no tools: pi's defaults");
	assert.deepEqual(buildPiArgs({ model: "zai/glm-5.4" }, { thinkingLevel: "max" }), ["--mode", "json", "-p", "--no-session", "--model", "zai/glm-5.4"], "a model without thinking: pi's settings decide");
});

test("specGate: plan-implementing agents need an approved spec, relative to the task's cwd", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-kit-plans-"));
	const worker = BUILTIN.find((a) => a.name === "worker")!;
	const explorer = BUILTIN.find((a) => a.name === "explorer")!;
	assert.equal(specGate(explorer, undefined, dir), undefined, "explorer is never gated");
	assert.equal(specGate(explorer, "nope.md", dir), undefined);

	assert.match(specGate(worker, undefined, dir) as string, /pass the plan file as spec/);
	assert.match(specGate(worker, "missing.md", dir) as string, /Spec not found/);

	writeFileSync(join(dir, "draft.md"), "---\nname: draft\nstatus: draft\n---\n# Plan\n");
	writeFileSync(join(dir, "nostatus.md"), "---\nname: x\n---\n# Plan\n");
	writeFileSync(join(dir, "approved.md"), "---\nname: ok\nstatus: approved\nmode: agents\n---\n# Plan\n");
	assert.match(specGate(worker, "draft.md", dir) as string, /is draft, not approved/);
	assert.match(specGate(worker, "nostatus.md", dir) as string, /no status in its frontmatter/);
	assert.equal(specGate(worker, "approved.md", dir), undefined);
	assert.deepEqual(readSpecStatus(join(dir, "approved.md")), { ok: true, status: "approved" });
	assert.equal(readSpecStatus(join(dir, "sub", "x.md")).ok, false, "a path under a missing directory");
});

test("usageRecords sums a child's assistant messages per model, in pi.appendUsage's shape", () => {
	const assistant = (model: string, usage: Record<string, unknown>): Message =>
		({ role: "assistant", provider: "zai", model, usage, timestamp: 0 }) as unknown as Message;
	const cost = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0, total: 3.5 };
	const messages = [
		assistant("glm-5.3-flash", { input: 10, output: 5, cacheRead: 100, cacheWrite: 0, totalTokens: 115, cost }),
		assistant("glm-5.3-flash", { input: 20, output: 7, cacheRead: 200, cacheWrite: 0, totalTokens: 227, cost }),
		{ role: "user", content: "x", timestamp: 0 } as unknown as Message,
		{ role: "assistant", provider: "zai", model: "glm-5.4", timestamp: 0 } as unknown as Message,
	];
	const records = usageRecords(messages, "worker");
	assert.equal(records.length, 1);
	assert.deepEqual(records[0], {
		kind: "subagent",
		provider: "zai",
		model: "glm-5.3-flash",
		note: "worker",
		usage: { input: 30, output: 12, cacheRead: 300, cacheWrite: 0, totalTokens: 342, cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 0, total: 7 } },
	});
	assert.deepEqual(usageRecords([], "worker"), []);
});

test("settleResult: a child still running or pending at the end counts as aborted; a settled one stays as it is", () => {
	const running = createRunningResult("worker", "a");
	const pending = createRunningResult("explorer", "b");
	pending.status = "pending";
	const done = createRunningResult("solver", "c");
	done.status = "completed";
	done.endedAt = 5;
	const settled = settleResult({ content: [], details: { mode: "parallel", results: [running, pending, done], isError: false } });
	assert.deepEqual(
		settled.details.results.map((r: { status: string }) => r.status),
		["aborted", "aborted", "completed"],
	);
	assert.equal(settled.details.results[0].errorMessage, "Subagent was aborted");
	assert.equal(typeof settled.details.results[0].endedAt, "number");
	assert.equal(settled.details.results[2], done, "a settled child is kept as is");
	assert.equal(settled.details.isError, true);
	const untouched = { content: [], details: { mode: "single" as const, results: [done], isError: false } };
	assert.equal(settleResult(untouched), untouched, "nothing to settle: the same result");
	assert.equal(settleResult({ content: [], details: { mode: "chain", results: [], isError: true } }).details.isError, true, "a forced error stays");
	const bare = { content: [{ type: "text" as const, text: "x" }], details: undefined };
	assert.equal(settleResult(bare as never), bare, "no details: the same result");
});

test("integration: explorer answers through a real pi child on flash, read-only, with the mock key", { timeout: 90_000 }, async () => {
	const { server, mock, close } = await realChildren([
		{ toolCalls: [{ name: "subagent", arguments: { agent: "explorer", task: "What is 2+2? One line." } }] },
		{ text: "## Answers\n### What is 2+2?\n4" },
		{ text: "The explorer says 4." },
	]);
	try {
		await mock.run("ask an explorer what 2+2 is");
		assert.equal(server.requests.length, 3, "main → child → main");
		const [main, child, after] = server.requests;
		assert.equal(main.body.model, "glm-5.4");
		assert.equal(child.body.model, "glm-5.3-flash", "the child runs the agent's model");
		assert.equal(child.authorization, `Bearer ${MOCK_API_KEY}`);
		const system = JSON.stringify((child.body.messages as Array<{ role: string; content: unknown }>)[0].content);
		assert.match(system, /You are an explorer/, "the agent's system prompt is appended");
		const toolNames = (child.body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
		assert.ok(toolNames.includes("bash") && !toolNames.includes("edit") && !toolNames.includes("subagent"), `read-only tools, no nesting: ${toolNames.join(",")}`);
		const last = (child.body.messages as Array<{ content: unknown }>).at(-1)?.content;
		assert.match(JSON.stringify(last), /Task: What is 2\+2/, "the task reaches the child");
		assert.equal(after.body.model, "glm-5.4", "the main turn resumes on main");
		assert.match(mock.session.getLastAssistantText() ?? "", /4/);
		const toolResult = mock.session.messages.find((m) => m.role === "toolResult");
		assert.match(JSON.stringify(toolResult?.content), /## Answers/, "the child's final message comes back as the tool result");
		const usage = mock.session.sessionManager.getEntries().find((e) => e.type === "usage" && (e as { kind?: string }).kind === "subagent") as { model: string; note: string; usage: { input: number } } | undefined;
		assert.equal(usage?.model, "glm-5.3-flash", "the child's usage is recorded in the parent");
		assert.equal(usage?.note, "explorer");
		assert.ok((usage?.usage.input ?? 0) > 0);
	} finally {
		await close();
	}
});

test("integration: while a child works every partial says running, none aborted; the final result is settled", { timeout: 90_000 }, async () => {
	const { close } = await realChildren([{ toolCalls: [{ name: "bash", arguments: { command: "echo hi" } }] }, { text: "4" }]);
	try {
		let tool: any;
		const pi = new Proxy({} as Record<string, unknown>, { get: (_t, key) => (key === "registerTool" ? (d: any) => (tool = d) : () => () => {}) });
		(await import(SUBAGENT_EXTENSION)).default(pi as never);
		const seen: Array<{ status: string; isError: boolean; error: string | undefined }> = [];
		const ctx = { cwd: process.cwd(), model: { provider: "zai", id: "glm-5.4" }, thinkingLevel: "high", hasUI: false, ui: {}, isProjectTrusted: () => false };
		const final = await tool.execute("c1", { agent: "explorer", task: "What is 2+2? One line." }, undefined, (partial: any) => {
			const r = partial.details.results[0];
			seen.push({ status: r.status, isError: partial.details.isError, error: r.errorMessage });
		}, ctx);
		assert.ok(seen.length > 0, "the child streamed partials");
		assert.deepEqual([...new Set(seen.map((s) => s.status))], ["running"], "every partial says running");
		assert.ok(seen.every((s) => !s.isError && s.error === undefined), "none is an error");
		assert.equal(final.details.results[0].status, "completed");
		assert.equal(final.details.isError, false);
		// The join key of the report: pi's id of a call is the same in the stream's events and in the message's toolCall part.
		const child = final.details.results[0];
		const callIds = child.calls.map((c: { toolCallId: string }) => c.toolCallId);
		const messageIds = child.messages.flatMap((m: any) => (m.role === "assistant" ? m.content.filter((p: any) => p.type === "toolCall").map((p: any) => p.id) : [])) as string[];
		assert.ok(messageIds.length > 0, "the child made a call");
		assert.ok(messageIds.every((id) => callIds.includes(id)), `every toolCall id in the messages is among the calls: ${messageIds.join(",")} vs ${callIds.join(",")}`);
	} finally {
		await close();
	}
});

test("integration: worker refuses to run without an approved spec; no child is spawned", async () => {
	const server = await startMockZai([
		{ toolCalls: [{ name: "subagent", arguments: { agent: "worker", task: "do the thing" } }] },
		{ text: "needs a spec first" },
	]);
	const mock = await createMockSession({ server, extensionPaths: [SUBAGENT_EXTENSION], catalog: ["glm-5.4", "glm-5.3-flash"], activeTools: ["subagent"] });
	try {
		await mock.run("have a worker do the thing");
		assert.deepEqual(server.requests.map((r) => r.body.model), ["glm-5.4", "glm-5.4"], "only the main model talked");
		const toolResult = mock.session.messages.find((m) => m.role === "toolResult");
		const content = JSON.stringify(toolResult?.content);
		assert.match(content, /implements a written spec/);
		assert.match(content, /status: approved/);
		assert.equal((toolResult as { isError?: boolean })?.isError, true);
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("the harness is never a child: PIKIT_SUBAGENT inherited from a worker's `npm test` is cleared for the session, kept for the children", async () => {
	const saved = process.env.PIKIT_SUBAGENT;
	process.env.PIKIT_SUBAGENT = "1";
	const server = await startMockZai([{ text: "ok" }]);
	try {
		const mock = await createMockSession({ server, extensionPaths: [SUBAGENT_EXTENSION], catalog: ["glm-5.4", "glm-5.3-flash"], activeTools: ["subagent"] });
		try {
			assert.equal(process.env.PIKIT_SUBAGENT, undefined, "the test process is the parent here, not a child agent");
			assert.equal(envForChild().PIKIT_SUBAGENT, "1", "a child still cannot spawn children");
		} finally {
			mock.dispose();
		}
	} finally {
		if (saved === undefined) delete process.env.PIKIT_SUBAGENT;
		else process.env.PIKIT_SUBAGENT = saved;
		await server.close();
	}
});
