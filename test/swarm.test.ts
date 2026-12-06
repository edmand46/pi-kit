/**
 * /swarm: the policy section reaches the request while the mode is on and is
 * gone once it is off; `/swarm <task>` is on for one run; a mode that is already
 * on is kept; the mode lives in a session entry, so a reload restores it.
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { SessionEntry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	DELEGATION_POLICY,
	createSwarmState,
	gateRead,
	isFileDump,
	modeLine,
	nextMode,
	parseSwarmArgs,
	READ_BUDGET,
	READ_SLICE,
	restoreMode,
	statusText,
	SWARM_CUSTOM_TYPE,
	toggledMode,
} from "../extensions/swarm.ts";
import { createMockSession, echoTool, type MockSession } from "./helpers/session.ts";
import { lastMessageText, messagesOf, startMockZai, type MockZaiServer } from "./helpers/mock-zai-server.ts";

const SWARM_EXTENSION = fileURLToPath(new URL("../extensions/swarm.ts", import.meta.url));

/** Every system message of a recorded request, joined: pi may send the policy as a patch after the first message. */
function systemText(server: MockZaiServer, request: number): string {
	return messagesOf(server.requests[request].body, "system")
		.map((message) => messageTextOf(message))
		.join("\n");
}

function messageTextOf(message: Record<string, unknown>): string {
	if (typeof message.content === "string") return message.content;
	return JSON.stringify(message.content ?? message);
}

/** The modes the session recorded, in order. */
function modes(mock: MockSession): string[] {
	return mock.session.sessionManager
		.getEntries()
		.filter((e) => e.type === "custom" && e.customType === SWARM_CUSTOM_TYPE)
		.map((e) => String((e as { data?: { mode?: unknown } }).data?.mode));
}

function modeEntry(mode: unknown): SessionEntry {
	return { type: "custom", customType: SWARM_CUSTOM_TYPE, data: { mode } } as unknown as SessionEntry;
}

test("args, toggle, restore and the policy text", () => {
	assert.deepEqual(parseSwarmArgs(""), { kind: "toggle" });
	assert.deepEqual(parseSwarmArgs("   "), { kind: "toggle" });
	assert.deepEqual(parseSwarmArgs("on"), { kind: "set", mode: "on" });
	assert.deepEqual(parseSwarmArgs(" OFF "), { kind: "set", mode: "off" });
	assert.deepEqual(parseSwarmArgs("  review the router for regressions "), { kind: "task", task: "review the router for regressions" });
	assert.deepEqual(parseSwarmArgs("On the trail"), { kind: "task", task: "On the trail" }, "only the bare word sets the mode");

	assert.equal(toggledMode("off"), "on");
	assert.equal(toggledMode("on"), "off");
	assert.equal(toggledMode("task"), "off");

	assert.equal(nextMode("off", { kind: "toggle" }), "on");
	assert.equal(nextMode("task", { kind: "toggle" }), "off");
	assert.equal(nextMode("off", { kind: "set", mode: "off" }), undefined, "already off");
	assert.equal(nextMode("on", { kind: "set", mode: "on" }), undefined, "already on");
	assert.equal(nextMode("task", { kind: "set", mode: "on" }), "on", "on during a task makes it stay");
	assert.equal(nextMode("off", { kind: "task", task: "x" }), "task", "a task turns it on from off");
	assert.equal(nextMode("on", { kind: "task", task: "x" }), undefined, "a mode that is already on is kept across a task");
	assert.equal(nextMode("task", { kind: "task", task: "x" }), undefined, "an earlier task keeps its one run");

	assert.equal(createSwarmState().mode, "off");
	assert.equal(createSwarmState("task").mode, "task");

	assert.equal(restoreMode([]), "off");
	assert.equal(restoreMode([{ type: "custom", customType: "other", data: { mode: "on" } } as unknown as SessionEntry]), "off");
	assert.equal(restoreMode([modeEntry("on")]), "on");
	assert.equal(restoreMode([modeEntry("on"), modeEntry("off"), { type: "message" } as unknown as SessionEntry]), "off");
	assert.equal(restoreMode([modeEntry("on"), modeEntry("task")]), "task", "the latest entry wins");
	assert.equal(restoreMode([modeEntry("on"), modeEntry("sideways")]), "off", "an unreadable mode is off");

	assert.equal(statusText("off"), undefined);
	assert.equal(statusText("on"), "swarm: on");
	assert.equal(statusText("task"), "swarm: on for this task");
	assert.match(modeLine("on"), /\/swarm off/);
	assert.match(modeLine("task"), /off when the run settles/);
	assert.equal(modeLine("off"), "swarm: off");

	assert.match(DELEGATION_POLICY, /delegate before doing/);
	assert.match(DELEGATION_POLICY, /`explorer`/);
	assert.match(DELEGATION_POLICY, /`tasks` mode/);
	assert.match(DELEGATION_POLICY, /Do not call worker, solver or reviewer without a spec/);
});

test("integration: on → the policy is in the request; off → it is not; a repeated command changes nothing and calls no model", async () => {
	const server = await startMockZai([{ text: "ok" }, { text: "ok" }, { text: "ok" }]);
	const mock = await createMockSession({ server, tools: [echoTool()], extensionPaths: [SWARM_EXTENSION] });
	try {
		await mock.run("/swarm on");
		await mock.run("/swarm on");
		assert.equal(server.requests.length, 0, "the command alone calls no model");
		assert.deepEqual(modes(mock), ["on"], "already on: no second entry");
		await mock.run("hello");
		assert.match(systemText(server, 0), /Swarm mode is on/);
		assert.match(systemText(server, 0), /<delegation-policy>/, "wrapped in the section's tag");

		await mock.run("/swarm off");
		await mock.run("/swarm off");
		assert.deepEqual(modes(mock), ["on", "off"], "already off: no second entry");
		await mock.run("hello");
		assert.doesNotMatch(systemText(server, 1), /Swarm mode is on/);

		await mock.run("/swarm");
		assert.deepEqual(modes(mock), ["on", "off", "on"], "a bare /swarm toggles off → on");
		await mock.run("/swarm");
		assert.deepEqual(modes(mock), ["on", "off", "on", "off"], "and on → off");
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: /swarm <task> runs the task with the policy and turns off when the run settles", async () => {
	const server = await startMockZai([{ text: "ok" }, { text: "ok" }]);
	const mock = await createMockSession({ server, tools: [echoTool()], extensionPaths: [SWARM_EXTENSION] });
	try {
		await mock.run("/swarm do X");
		assert.equal(server.requests.length, 1, "the task ran as a user message");
		assert.equal(lastMessageText(server.requests[0].body), "do X");
		assert.match(systemText(server, 0), /Swarm mode is on/);
		assert.deepEqual(modes(mock), ["task", "off"], "on for the run, off when it settled");

		await mock.run("hello");
		assert.doesNotMatch(systemText(server, 1), /Swarm mode is on/, "the next run has no policy");
		assert.deepEqual(modes(mock), ["task", "off"]);
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: a mode that is already on is kept across a task; a task settles to off, and /swarm on then keeps it on", async () => {
	const server = await startMockZai([{ text: "ok" }, { text: "ok" }, { text: "ok" }]);
	const mock = await createMockSession({ server, tools: [echoTool()], extensionPaths: [SWARM_EXTENSION] });
	try {
		await mock.run("/swarm on");
		await mock.run("/swarm more");
		assert.match(systemText(server, 0), /Swarm mode is on/);
		assert.equal(lastMessageText(server.requests[0].body), "more");
		assert.deepEqual(modes(mock), ["on"], "no new entry, no auto-off for a mode that was already on");
		await mock.run("hello");
		assert.match(systemText(server, 1), /Swarm mode is on/);
		assert.deepEqual(modes(mock), ["on"]);
	} finally {
		mock.dispose();
		await server.close();
	}

	const upgrade = await startMockZai([{ text: "ok" }, { text: "ok" }]);
	const kept = await createMockSession({ server: upgrade, tools: [echoTool()], extensionPaths: [SWARM_EXTENSION] });
	try {
		await kept.run("/swarm first");
		await kept.run("/swarm on");
		assert.deepEqual(modes(kept), ["task", "off", "on"], "the task's run settled it off; /swarm on then turned it on for good");
		await kept.run("hello");
		assert.deepEqual(modes(kept), ["task", "off", "on"], "nothing turns a manual on off");
		assert.match(systemText(upgrade, 1), /Swarm mode is on/);
	} finally {
		kept.dispose();
		await upgrade.close();
	}
});

test("integration: a reload restores the mode from the entry", async () => {
	const server = await startMockZai([{ text: "ok" }, { text: "ok" }]);
	const mock = await createMockSession({ server, tools: [echoTool()], extensionPaths: [SWARM_EXTENSION] });
	try {
		await mock.run("/swarm on");
		await mock.session.reload();
		await mock.run("hello");
		assert.match(systemText(server, 0), /Swarm mode is on/, "the policy is back without a new command");
		await mock.run("/swarm off");
		await mock.session.reload();
		await mock.run("hello");
		assert.doesNotMatch(systemText(server, 1), /Swarm mode is on/);
	} finally {
		mock.dispose();
		await server.close();
	}
});

/** The tools the gate acts on, as fakes that report the arguments they ran with. */
function fakeTool(name: "read" | "bash"): ToolDefinition {
	const properties = name === "read" ? { path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } } : { command: { type: "string" } };
	return {
		name,
		label: name,
		description: `fake ${name}`,
		parameters: { type: "object", properties, required: [name === "read" ? "path" : "command"] },
		execute: async (_id: string, params: Record<string, unknown>) => ({
			content: [{ type: "text", text: name === "read" ? `read ${(params.limit as number | undefined) ?? "all"} lines of ${params.path}` : `ran: ${params.command}` }],
			details: {},
		}),
	} as unknown as ToolDefinition;
}

/** Every tool result of the session, as `toolName: text`, in order. */
function toolResults(mock: MockSession): string[] {
	return mock.session.sessionManager
		.getEntries()
		.filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message" && e.message.role === "toolResult")
		.map((e) => { const m = e.message as { toolName?: string; content?: Array<{ type: string; text?: string }> }; return `${m.toolName}: ${(m.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("")}`; });
}

test("the read gate: sliced to READ_SLICE, refused past READ_BUDGET; a file dump in bash is refused", () => {
	assert.deepEqual(gateRead(0, {}), { limit: READ_SLICE, lines: READ_SLICE, sliced: true }, "no limit: the slice");
	assert.deepEqual(gateRead(0, { limit: 20 }), { limit: 20, lines: 20, sliced: false }, "a short read runs as asked");
	assert.equal(gateRead(0, { limit: 500 }).limit, READ_SLICE, "a long read is sliced");
	const full = READ_BUDGET - READ_SLICE;
	assert.equal(gateRead(full, {}).lines, READ_SLICE, "the last slice that fits");
	const over = gateRead(full + 1, {});
	assert.match(over.block ?? "", new RegExp(`${full + 1} of ${READ_BUDGET} lines this run`), "one line over: refused, with the count");
	assert.match(over.block ?? "", /subagent\(\{ agent: "explorer"/);
	assert.equal(gateRead(READ_BUDGET, { limit: 1 }).block !== undefined, true, "nothing left in the budget");

	for (const command of ["cat README.md", "sed -n 1,50p src/a.ts", "head -n 20 foo.ts", "tail foo.log", "cd x && cat y.md"]) assert.ok(isFileDump(command), command);
	for (const command of ["ls | head", "npm test 2>&1 | tail -5", "cat <<EOF", "cat > out.txt", "git diff --stat", "sed -i s/a/b/ x.ts"]) assert.ok(!isFileDump(command), command);
});

test("integration: while on, read is sliced and noted, a dump is refused, the budget runs out; off — read runs as asked", async () => {
	const server = await startMockZai([
			{ toolCalls: [{ name: "read", arguments: { path: "big.ts" }, id: "r1" }] },
			{ toolCalls: [{ name: "read", arguments: { path: "small.ts", limit: 20 }, id: "r2" }] },
			{ toolCalls: [{ name: "bash", arguments: { command: "cat README.md" }, id: "b1" }] },
			{ text: "done" },
	]);
	const mock = await createMockSession({ server, tools: [fakeTool("read"), fakeTool("bash")], extensionPaths: [SWARM_EXTENSION] });
	try {
		await mock.run("/swarm on");
		await mock.run("прочитай");
		const results = toolResults(mock);
		assert.match(results[0] ?? "", /^read: read 60 lines of big\.ts/, "the whole file asked, the slice read");
		assert.match(results[0] ?? "", /swarm: sliced to 60 lines — 60\/400 lines read this run; the rest through the explorer\.$/m, "the note says what happened and where the rest goes");
		assert.equal(results[1], "read: read 20 lines of small.ts", "a short read runs as asked, no note");
		assert.match(results[2] ?? "", /^bash: swarm: a file dump goes through `read`/, "cat is refused with the way out");

		// Off: the same read runs whole.
		await mock.run("/swarm off");
		server.setSteps([{ toolCalls: [{ name: "read", arguments: { path: "big.ts" }, id: "r3" }] }, { text: "done" }]);
		await mock.run("прочитай");
		assert.equal(toolResults(mock).at(-1), "read: read all lines of big.ts", "no gate while off");

		// The budget: seven whole-file reads in one run — the seventh is refused with the count.
		await mock.run("/swarm on");
		const seven = Array.from({ length: 7 }, (_, i) => ({ name: "read", arguments: { path: `f${i}.ts` }, id: `s${i}` }));
		server.setSteps([{ toolCalls: seven }, { text: "done" }]);
		await mock.run("прочитай много");
		const last = toolResults(mock).at(-1) ?? "";
		assert.match(last, /^read: swarm: your own reads are budgeted — 360 of 400 lines this run, and this one asks for 60 more/, "six slices fit, the seventh is refused");
	} finally {
		mock.dispose();
		await server.close();
	}
});
