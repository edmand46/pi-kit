/**
 * Spike: proves the pi mechanisms glm builds on, end to end through the
 * real agent loop, against the mock Z.ai server.
 *
 *  (a) `before_provider_request` sees the serialized payload and can replace it.
 *  (b) a hidden custom_message + `continue: true` at `turn_end` reaches the next
 *      request of the same run.
 *  (c) a `context_edit` draft at `turn_end` replaces the tool result in the next
 *      request, and the smaller projection keeps pi from compacting.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SPIKE_CONTINUE_TEXT } from "../fixtures/spike-extension.ts";
import { lastMessageText, messageText, messagesOf, startMockZai } from "../helpers/mock-zai-server.ts";
import { createMockSession, echoTool, type MockSession } from "../helpers/session.ts";

const SPIKE_EXTENSION = fileURLToPath(new URL("../fixtures/spike-extension.ts", import.meta.url));

async function withSession<T>(
	options: Parameters<typeof createMockSession>[0],
	fn: (mock: MockSession) => Promise<T>,
): Promise<T> {
	const mock = await createMockSession({ ...options, extensionPaths: [SPIKE_EXTENSION] });
	try {
		return await fn(mock);
	} finally {
		mock.dispose();
	}
}

test("(a) before_provider_request sees the serialized payload and can replace it", async () => {
	const server = await startMockZai([{ text: "ok" }]);
	try {
		await withSession({ server, tools: [echoTool()] }, async ({ run }) => {
			await run("hello");
		});
		assert.equal(server.requests.length, 1);
		const body = server.requests[0].body;
		assert.equal(body.model, "glm-5.4");
		assert.deepEqual(body.metadata, { originalThinking: "enabled" }, "hook saw the payload and its replacement reached the wire");
		assert.deepEqual(body.thinking, { type: "enabled", clear_thinking: false }, "pi's zai thinking format (pi clamps 'off' to a visible level, so 'disabled' never comes from pi itself)");
		assert.equal(body.reasoning_effort, "high", "pi's default for this model: 'medium' clamps up to 'high'");
		assert.equal(body.tool_stream, true, "pi asked Z.ai to stream tool arguments");
		assert.equal(body.max_tokens, 131_072, "pi sends the model's output limit unchanged");
	} finally {
		await server.close();
	}
});

test("(b) hidden continue message at turn_end reaches the next request of the same run", async () => {
	const server = await startMockZai([
		{ text: "Part one is cut off", finishReason: "length" },
		{ text: "Part two finishes the thought" },
	]);
	try {
		await withSession({ server, tools: [echoTool()] }, async ({ session, run }) => {
			await run("write something long");
			assert.equal(server.requests.length, 2, "one run, two provider requests");
			const second = server.requests[1].body;
			assert.equal(lastMessageText(second), SPIKE_CONTINUE_TEXT, "continue text is the last message");
			const assistant = messagesOf(second, "assistant");
			assert.equal(assistant.length, 1, "the truncated assistant stays in history ahead of the continue message");
			assert.equal(messageText(assistant[0]), "Part one is cut off");
			assert.ok(session.messages.some((m) => m.role === "custom" && (m as { display?: boolean }).display === false), "hidden custom message in session");
			assert.equal(session.getLastAssistantText(), "Part two finishes the thought");
		});
	} finally {
		await server.close();
	}
});

test("(c) context_edit draft at turn_end replaces the tool result in the next request", async () => {
	const server = await startMockZai([
		{ toolCalls: [{ name: "echo", arguments: { text: "BIG TOOL OUTPUT ".repeat(300) } }] },
		{ text: "done" },
	]);
	try {
		await withSession({ server, tools: [echoTool()] }, async ({ session, run }) => {
			await run("echo something");
			assert.equal(server.requests.length, 2);
			const second = server.requests[1].body;
			const toolMessages = messagesOf(second, "tool");
			assert.equal(toolMessages.length, 1);
			assert.deepEqual(toolMessages[0].content, "[cleared]", "tool result replaced for the model");
			const entries = session.sessionManager.getEntries();
			assert.ok(entries.some((e) => e.type === "context_edit"), "edit persisted in the session tree");
		});
	} finally {
		await server.close();
	}
});

test("(c2) the cleared result keeps pi from compacting a small window", async () => {
	const bigOutput = "BIG TOOL OUTPUT ".repeat(300); // ~4.5k chars
	const server = await startMockZai([
		{ toolCalls: [{ name: "echo", arguments: { text: bigOutput } }] },
		{ text: "done" },
	]);
	try {
		await withSession(
			{
				server,
				tools: [echoTool()],
				model: { baseUrl: `${server.url}/api/coding/paas/v4`, contextWindow: 3_000, maxTokens: 1_000 },
				settings: { compaction: { enabled: true, reserveTokens: 800, keepRecentTokens: 200 } },
			},
			async ({ session, run }) => {
				await run("echo something");
				const entries = session.sessionManager.getEntries();
				assert.equal(entries.filter((e) => e.type === "compaction").length, 0, "no compaction entry");
				assert.equal(server.requests.length, 2, "no extra summarization request");
			},
		);
	} finally {
		await server.close();
	}
});
