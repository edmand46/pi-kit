/**
 * Continue: a response cut by the output limit is resumed with a hidden
 * instruction, at most `maxPerTurn` times, and only when the window has room.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { CONTINUE_TEXT, outputRoom, shouldContinue } from "../../extensions/glm/continue.ts";
import { DEFAULT_CONFIG } from "../../extensions/glm/config.ts";
import { GLM_EXTENSION, createMockSession, echoTool, fakeGlmModel } from "../helpers/session.ts";
import { lastMessageText, startMockZai } from "../helpers/mock-zai-server.ts";

const CUT = { text: "Part one is cut off", finishReason: "length" } as const;
const DONE = { text: "Part two finishes the thought" } as const;

const assistant = (stopReason: string): AgentMessage => ({ role: "assistant", content: [{ type: "text", text: "x" }], stopReason, usage: undefined, timestamp: 0 }) as unknown as AgentMessage;

test("shouldContinue resumes a length-cut response while under the per-run limit", () => {
	const settings = DEFAULT_CONFIG.continue;
	assert.deepEqual(shouldContinue(assistant("length"), settings, 0, 50_000), { continue: true, room: 50_000 });
	assert.deepEqual(shouldContinue(assistant("stop"), settings, 0, 50_000), { continue: false, skipped: "not_length", room: 50_000 });
	assert.deepEqual(shouldContinue(assistant("toolUse"), settings, 0, 50_000), { continue: false, skipped: "not_length", room: 50_000 });
	assert.deepEqual(shouldContinue({ role: "user", content: "x", timestamp: 0 } as AgentMessage, settings, 0, 50_000), { continue: false, skipped: "not_length", room: 50_000 });
	assert.deepEqual(shouldContinue(assistant("length"), settings, 3, 50_000), { continue: false, skipped: "max_per_turn", room: 50_000 });
	assert.deepEqual(shouldContinue(assistant("length"), settings, 2, 50_000), { continue: true, room: 50_000 });
	assert.deepEqual(shouldContinue(assistant("length"), settings, 0, 8_191), { continue: false, skipped: "no_room", room: 8_191 });
	assert.deepEqual(shouldContinue(assistant("length"), settings, 0, 8_192), { continue: true, room: 8_192 });
	assert.deepEqual(shouldContinue(assistant("length"), settings, 0, undefined), { continue: true, room: undefined }, "unknown room does not block");
	assert.deepEqual(shouldContinue(assistant("length"), { ...settings, enabled: false }, 0, 50_000), { continue: false, skipped: "disabled", room: 50_000 });
});

test("outputRoom subtracts context and pi's fixed margin from the window", () => {
	const model = fakeGlmModel({ baseUrl: "http://unused", contextWindow: 10_000 });
	assert.equal(outputRoom(model, 1_000), 10_000 - 1_000 - 4_096);
	assert.equal(outputRoom(model, 9_999), 0, "never negative");
	assert.equal(outputRoom(model, undefined), undefined);
	assert.equal(outputRoom(model, null), undefined);
	assert.equal(outputRoom(undefined, 1_000), undefined);
});

test("integration: a length-cut response is resumed once with the hidden instruction", async () => {
	const server = await startMockZai([CUT, DONE]);
	const mock = await createMockSession({ server, tools: [echoTool()], extensionPaths: [GLM_EXTENSION] });
	try {
		await mock.run("write something long");
		assert.equal(server.requests.length, 2, "one run, two provider requests");
		const second = server.requests[1].body;
		assert.equal(lastMessageText(second), CONTINUE_TEXT);
		assert.equal(mock.session.getLastAssistantText(), DONE.text, "the resumed answer is what the user sees");
		assert.ok(mock.session.messages.some((m) => m.role === "custom" && (m as { display?: boolean }).display === false), "hidden custom message in session");
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: at most maxPerTurn continues per run, then the run ends", async () => {
	const server = await startMockZai([CUT, CUT, CUT, CUT, DONE]);
	const mock = await createMockSession({ server, extensionPaths: [GLM_EXTENSION] });
	try {
		await mock.run("write something long");
		assert.equal(server.requests.length, 4, "initial request + 3 continues; the fourth cut ends the run");
		assert.equal(mock.session.getLastAssistantText(), "Part one is cut off");
		server.setSteps([CUT, DONE]);
		await mock.run("and again");
		assert.equal(server.requests.length, 6, "a new run starts with a fresh continue budget");
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: no continue when the next request would have less output room than minRoomTokens", async () => {
	const server = await startMockZai([{ ...CUT, usage: { promptTokens: 9_500, completionTokens: 10 } }, DONE]);
	const mock = await createMockSession({
		server,
		extensionPaths: [GLM_EXTENSION],
		model: { contextWindow: 20_000 },
		settings: { compaction: { enabled: false } },
	});
	try {
		await mock.run("write something long");
		assert.equal(server.requests.length, 1, "10_000 − 9_510 − 4_096 ≈ 6.4k of room is below 8_192: not resumed");
		assert.equal(mock.session.getLastAssistantText(), CUT.text);
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: inert when glm is not active for the model; off in glm.json", async () => {
	for (const [label, glmConfig] of [["inactive", { providers: [], baseUrlHosts: [] }], ["disabled", { continue: { enabled: false } }]] as const) {
		const server = await startMockZai([CUT, DONE]);
		const mock = await createMockSession({ server, extensionPaths: [GLM_EXTENSION], glmConfig: { ...glmConfig } });
		try {
			await mock.run("write something long");
			assert.equal(server.requests.length, 1, label);
		} finally {
			mock.dispose();
			await server.close();
		}
	}
});
