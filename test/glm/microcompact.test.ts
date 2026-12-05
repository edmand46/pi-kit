/**
 * Microcompact: under pressure, old tool results are replaced in the session
 * tree with a placeholder so pi's full compaction stays out of the way.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionProjection } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../../extensions/glm/config.ts";
import { CLEARED_TEXT, formatMicrocompact, isClearable, planMicrocompact } from "../../extensions/glm/microcompact.ts";
import { GLM_EXTENSION, createMockSession, echoTool } from "../helpers/session.ts";
import { messageText, messagesOf, startMockZai } from "../helpers/mock-zai-server.ts";

const BIG = "BIG TOOL OUTPUT ".repeat(300); // ~4.5k chars, ~1.1k tokens

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 0 }) as AgentMessage;
const assistant = (...names: string[]): AgentMessage => ({ role: "assistant", content: names.map((name, i) => ({ type: "toolCall", id: `c${i}`, name, arguments: {} })), stopReason: "toolUse", timestamp: 0 }) as unknown as AgentMessage;
const result = (toolName: string, text: string, extra: Partial<Record<"content" | "isError", unknown>> = {}): AgentMessage => ({ role: "toolResult", toolCallId: "c", toolName, content: [{ type: "text", text }], isError: false, timestamp: 0, ...extra }) as unknown as AgentMessage;

/** A projection of `rounds` assistant tool-call rounds, each answered by one tool result. */
function projection(rounds: Array<{ tool: string; text: string; extra?: object }>): SessionProjection {
	let n = 0;
	const entry = (message: AgentMessage) => ({ sourceEntry: { type: "message", id: `e${++n}`, parentId: null, timestamp: "" }, messages: [message] });
	const entries = [entry(user("go"))];
	for (const round of rounds) {
		entries.push(entry(assistant(round.tool)), entry(result(round.tool, round.text, round.extra)));
	}
	return { entries, messages: entries.flatMap((e) => e.messages), branchSummary: undefined } as unknown as SessionProjection;
}

const settings = { ...DEFAULT_CONFIG.microcompact, compactableTools: ["read", "bash"] };

test("planMicrocompact clears results older than keepGroups and keeps the recent rounds", () => {
	const p = projection([1, 2, 3, 4, 5, 6, 7].map((i) => ({ tool: "read", text: `output ${i} `.repeat(200) })));
	const plan = planMicrocompact(p, settings, 0.9, 123);
	assert.equal(plan.edits.length, 2, "7 rounds, keep 5: the first two go");
	assert.deepEqual(plan.edits.map((e) => e.targetId), ["e3", "e5"], "results are the odd entries after e1 = user");
	assert.deepEqual(plan.edits[0].replacement, { content: [{ type: "text", text: CLEARED_TEXT }] });
	assert.equal(plan.record?.clearedResults, 2);
	assert.equal(plan.record?.pressure, 0.9);
	assert.equal(plan.record?.at, 123);
	assert.ok((plan.record?.tokensSaved ?? 0) > 500);
});

test("planMicrocompact stands down when disabled, below pressure, with nothing to clear, or for pocket change", () => {
	const p = projection([{ tool: "read", text: BIG }, { tool: "read", text: BIG }]);
	assert.deepEqual(planMicrocompact(p, { ...settings, enabled: false }, 0.9), { edits: [], skipped: "disabled" });
	assert.deepEqual(planMicrocompact(p, settings, 0.84), { edits: [], skipped: "no_pressure" });
	assert.deepEqual(planMicrocompact(p, settings, undefined), { edits: [], skipped: "no_pressure" });
	assert.deepEqual(planMicrocompact(p, { ...settings, keepGroups: 5 }, 0.9), { edits: [], skipped: "nothing_to_clear" });
	assert.deepEqual(planMicrocompact(p, { ...settings, keepGroups: 1, minSavingsTokens: 100_000 }, 0.9), { edits: [], skipped: "too_little_saved" });
});

test("only listed tools with plain text are clearable; MCP, images and already-cleared results stay", () => {
	assert.equal(isClearable(result("read", "x"), ["read"]), true);
	assert.equal(isClearable(result("bash", "x"), ["read"]), false, "tool not listed");
	assert.equal(isClearable(result("mcp__srv__tool", "x"), ["read", "bash"]), false, "MCP tool");
	assert.equal(isClearable(result("read", "x", { content: [{ type: "image", data: "aGk=", mimeType: "image/png" }] }), ["read"]), false, "image result");
	assert.equal(isClearable(result("read", CLEARED_TEXT), ["read"]), false, "already cleared");
	assert.equal(isClearable(result("read", "", { content: [] }), ["read"]), false, "empty result");
	assert.equal(isClearable(user("x"), ["read"]), false);
	assert.equal(isClearable(result("read", "x", { isError: true }), ["read"]), true, "an old error is still old output");
});

test("the transcript line names pressure, count and savings", () => {
	assert.equal(formatMicrocompact({ at: 0, pressure: 0.87, clearedResults: 12, tokensSaved: 9_100 }), "glm microcompact · pressure 87% · cleared 12 results · ~9k tokens");
	assert.equal(formatMicrocompact({ at: 0, pressure: 0.9, clearedResults: 1, tokensSaved: 300 }), "glm microcompact · pressure 90% · cleared 1 result · ~300 tokens");
});

test("integration: under pressure the oldest tool result is cleared on the wire and pi does not compact", async () => {
	const steps = [
		{ toolCalls: [{ name: "echo", arguments: { text: BIG } }] },
		{ text: "first done" },
		{ toolCalls: [{ name: "echo", arguments: { text: BIG } }], usage: { promptTokens: 15_000, completionTokens: 12 } },
		{ text: "SUMMARY" },
		{ text: "second done" },
	];
	const sessionOptions = {
		tools: [echoTool()],
		model: { contextWindow: 20_000, maxTokens: 1_000 },
		settings: { compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 200 } },
	};
	// Control: 15_012 + ~1_200 tokens of the second result is just over pi's 16_000-token threshold.
	const control = await startMockZai(steps);
	try {
		const mock = await createMockSession({ server: control, ...sessionOptions });
		await mock.run("echo something");
		await mock.run("echo again");
		assert.ok(mock.session.sessionManager.getEntries().some((e) => e.type === "compaction"), "control: pi compacted");
		assert.ok(control.requests.length >= 5, `control: summary request plus the continuation (${control.requests.length} requests)`);
		mock.dispose();
	} finally {
		await control.close();
	}
	const server = await startMockZai(steps);
	const mock = await createMockSession({ server, ...sessionOptions, extensionPaths: [GLM_EXTENSION], glmConfig: { microcompact: { compactableTools: ["echo"], keepGroups: 1 } } });
	try {
		await mock.run("echo something");
		await mock.run("echo again");
		assert.equal(server.requests.length, 4, "no summarization request");
		const fourth = server.requests[3].body;
		const tools = messagesOf(fourth, "tool");
		assert.equal(tools.length, 2);
		assert.equal(messageText(tools[0]), CLEARED_TEXT, "oldest result replaced for the model");
		assert.equal(messageText(tools[1]), BIG, "latest result intact");
		const entries = mock.session.sessionManager.getEntries();
		assert.equal(entries.filter((e) => e.type === "compaction").length, 0, "no compaction");
		assert.equal(entries.filter((e) => e.type === "context_edit").length, 1, "edit persisted in the session tree");
		const record = entries.find((e) => e.type === "custom" && e.customType === "glm.microcompact") as { data?: { clearedResults: number } } | undefined;
		assert.equal(record?.data?.clearedResults, 1, "transcript entry written");
	} finally {
		mock.dispose();
		await server.close();
	}
});
