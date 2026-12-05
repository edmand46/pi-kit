/**
 * Doom-loop reminder: the third identical call gets a reminder appended to its
 * result — tool name and count only, capped per run, reset per run.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionMessageEntry, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../../extensions/glm/config.ts";
import { callKey, reminderText, stableJson, trackToolResult } from "../../extensions/glm/doom-loop.ts";
import { createState, resetRunState } from "../../extensions/glm/state.ts";
import { GLM_EXTENSION, createMockSession, echoTool } from "../helpers/session.ts";
import { messagesOf, startMockZai } from "../helpers/mock-zai-server.ts";

const settings = DEFAULT_CONFIG.doomLoop;

function resultEvent(toolName: string, input: unknown, text = "same output"): ToolResultEvent {
	return { type: "tool_result", toolCallId: "c", toolName, input: input as Record<string, unknown>, content: [{ type: "text", text }], isError: false } as unknown as ToolResultEvent;
}

test("stableJson ignores key order and callKey separates tool from input", () => {
	assert.equal(stableJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
	assert.equal(callKey("read", { path: "a" }), 'read\n{"path":"a"}');
	assert.notEqual(callKey("read", { path: "a" }), callKey("bash", { path: "a" }));
});

test("reminder names the tool and the count, never the input", () => {
	const text = reminderText("read", 6);
	assert.match(text, /^<system-reminder>.*<\/system-reminder>$/);
	assert.match(text, /read has now been called 6 times/);
	assert.doesNotMatch(text, /identical arguments\. The same call will return the same result\. Change[\s\S]*secret-input/, "no input echoed");
});

test("a reminder lands on every threshold-th identical call, capped per run", () => {
	const state = createState();
	const read = () => trackToolResult(resultEvent("read", { path: "/secret-input", depth: 2 }), settings, state);
	const reminders: number[] = [];
	for (let call = 1; call <= 12; call++) {
		const decision = read();
		if (call === 3) {
			assert.equal(decision.content?.length, 2, "3rd: reminder appended to the stored content");
			assert.match((decision.content?.[1] as { text: string }).text, /read has now been called 3 times/);
			assert.doesNotMatch((decision.content?.[1] as { text: string }).text, /secret-input/);
		}
		if (decision.reminder) reminders.push(call);
	}
	assert.deepEqual(reminders, [3, 6, 9], "every third repeat, then the cap of 3 per run");
	assert.equal(state.remindersThisTurn, 3);
	assert.equal(state.remindersTotal, 3);
	resetRunState(state);
	assert.deepEqual(read(), {}, "new run: streak starts over");
	assert.equal(state.streakCount, 1);
});

test("a different call breaks the streak; disabled means nothing is tracked", () => {
	const state = createState();
	trackToolResult(resultEvent("read", { path: "a" }), settings, state);
	trackToolResult(resultEvent("read", { path: "a" }), settings, state);
	assert.deepEqual(trackToolResult(resultEvent("read", { path: "b" }), settings, state), {}, "changed input");
	assert.deepEqual(trackToolResult(resultEvent("read", { path: "b" }), settings, state), {});
	const third = trackToolResult(resultEvent("read", { path: "b" }), settings, state);
	assert.ok(third.reminder, "new streak reaches its own threshold");
	const off = createState();
	for (let i = 0; i < 6; i++) assert.deepEqual(trackToolResult(resultEvent("read", { path: "a" }), { ...settings, enabled: false }, off), {});
});

test("integration: the third identical result carries the reminder on the wire and in the session", async () => {
	const call = { toolCalls: [{ name: "echo", arguments: { text: "same" } }] };
	const server = await startMockZai([call, call, call, call, { text: "done" }]);
	const mock = await createMockSession({ server, tools: [echoTool()], extensionPaths: [GLM_EXTENSION] });
	try {
		await mock.run("go");
		assert.equal(server.requests.length, 5, "four identical calls, then the model gives up");
		const fifth = server.requests[4].body;
		const tools = messagesOf(fifth, "tool");
		assert.equal(tools.length, 4);
		assert.doesNotMatch(String(tools[1].content), /system-reminder/);
		assert.match(String(tools[2].content), /echo has now been called 3 times in a row/, "3rd result carries the reminder");
		assert.doesNotMatch(String(tools[3].content), /system-reminder/, "4th is silent");
		assert.match(String(tools[2].content), /^same\n<system-reminder>/, "original text first, reminder appended");
		const stored = mock.session.sessionManager.getEntries().filter((e): e is SessionMessageEntry => e.type === "message" && e.message.role === "toolResult");
		assert.equal(stored[2].message.role, "toolResult");
		assert.match(JSON.stringify(stored[2].message.content), /system-reminder/, "persisted in the session");
	} finally {
		mock.dispose();
		await server.close();
	}
});
