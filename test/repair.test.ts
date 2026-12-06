/**
 * repair: the argument slips the sessions show, fixed in the assistant message
 * before pi validates the calls; the `edit` slip that cannot be fixed gets a
 * hint on pi's error.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { editHint, fitHeader, fitLabel, repairContent, repairQuestionnaire, repairTodo, repairToolCall } from "../extensions/repair.ts";
import { createMockSession, type MockSession } from "./helpers/session.ts";
import { startMockZai } from "./helpers/mock-zai-server.ts";

const REPAIR_EXTENSION = fileURLToPath(new URL("../extensions/repair.ts", import.meta.url));
const LONG = "Радиус от игры (default 8), свой RLE+палитра, бюджет байт/тик (Recommended)";

/** A tool with a strict schema: `action` required, as rpiv-todo's. */
function todoTool(): ToolDefinition {
	return {
		name: "todo",
		label: "Todo",
		description: "Manage a task list.",
		parameters: {
			type: "object",
			properties: { action: { type: "string" }, tasks: { type: "array", items: { type: "object" } }, subject: { type: "string" }, id: { type: "number" } },
			required: ["action"],
		} as unknown as ToolDefinition["parameters"],
		execute: async (_id: string, params: unknown) => ({
			content: [{ type: "text" as const, text: `${(params as { action: string }).action} ${(params as { tasks?: unknown[] }).tasks?.length ?? 0}` }],
			details: {},
		}),
	} as unknown as ToolDefinition;
}

/** A questionnaire tool with the rpiv limits: label ≤ 60, header ≤ 16. */
function askTool(): ToolDefinition {
	return {
		name: "ask_user_question",
		label: "Ask",
		description: "Ask the user.",
		parameters: {
			type: "object",
			properties: {
				questions: {
					type: "array",
					items: {
						type: "object",
						properties: {
							question: { type: "string" },
							header: { type: "string", maxLength: 16 },
							options: {
								type: "array",
								items: {
									type: "object",
									properties: { label: { type: "string", maxLength: 60 }, description: { type: "string" } },
									required: ["label", "description"],
								},
							},
						},
						required: ["question", "header", "options"],
					},
				},
			},
			required: ["questions"],
		} as unknown as ToolDefinition["parameters"],
		execute: async (_id: string, params: unknown) => ({
			content: [{ type: "text" as const, text: JSON.stringify((params as { questions: Array<{ header: string; options: Array<{ label: string }> }> }).questions.map((q) => [q.header, q.options[0]?.label])) }],
			details: {},
		}),
	} as unknown as ToolDefinition;
}

/** An edit tool with the pair schema. */
function editTool(): ToolDefinition {
	return {
		name: "edit",
		label: "Edit",
		description: "Edit a file.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
				edits: {
					type: "array",
					items: {
						type: "object",
						properties: { oldText: { type: "string" }, newText: { type: "string" } },
						required: ["oldText", "newText"],
					},
				},
			},
			required: ["path", "edits"],
		} as unknown as ToolDefinition["parameters"],
		execute: async () => ({ content: [{ type: "text" as const, text: "edited" }], details: {} }),
	} as unknown as ToolDefinition;
}

const RESULTS = (mock: MockSession) => mock.session.sessionManager.getEntries().filter((e) => e.type === "message" && e.message.role === "toolResult").map((e) => (e as { message: { content: Array<{ type: string; text?: string }> } }).message.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n"));

test("todo without action: tasks or subject mean create, an id means update, anything else is left alone", () => {
	assert.deepEqual(repairTodo({ tasks: [{ subject: "a" }, { subject: "b" }] }), { args: { tasks: [{ subject: "a" }, { subject: "b" }], action: "create" }, notes: ["todo.action ← create"] });
	assert.deepEqual(repairTodo({ subject: "one" }), { args: { subject: "one", action: "create" }, notes: ["todo.action ← create"] });
	assert.deepEqual(repairTodo({ id: 3, status: "completed" }), { args: { id: 3, status: "completed", action: "update" }, notes: ["todo.action ← update"] });
	assert.equal(repairTodo({ action: "list" }), undefined, "explicit action: untouched");
	assert.equal(repairTodo({ status: "pending" }), undefined, "no shape to infer from: pi's validation reports it");
	assert.equal(repairTodo("edit"), undefined);
	assert.equal(repairToolCall("write", { tasks: [] }), undefined, "other tools are never touched");
});

test("labels are fitted to 60 characters at a word boundary and keep their (Recommended); headers to 16", () => {
	const fitted = fitLabel(LONG);
	assert.equal(LONG.length, 75);
	assert.ok(fitted.length <= 60, `${fitted.length}: ${fitted}`);
	assert.ok(fitted.endsWith("… (Recommended)"), fitted);
	assert.equal(fitLabel("MIT (Recommended)"), "MIT (Recommended)");
	assert.equal(fitLabel("A very long label without any recommendation suffix at all, way over the limit"), "A very long label without any recommendation suffix at all,…");
	assert.equal(fitLabel("x".repeat(70)), `${"x".repeat(59)}…`, "no word to cut at: a hard cut");
	assert.equal(fitHeader("Сохранение карты", 16), "Сохранение карты");
	assert.equal(fitHeader("A header that is far too long for a chip"), "A header that…");
	const fix = repairQuestionnaire({ questions: [{ question: "?", header: "A header that is far too long for a chip", options: [{ label: LONG, description: "d" }, { label: "short", description: "d" }] }] });
	assert.ok(fix);
	assert.equal((fix.args.questions as Array<{ header: string }>)[0].header, "A header that…");
	assert.equal(fitLabel((fix.args.questions as Array<{ options: Array<{ label: string }> }>)[0].options[0].label).length, fitted.length);
	assert.deepEqual(fix.notes, ["questions.0.header 40→16", "questions.0.options.0.label 75→60"]);
	assert.equal(repairQuestionnaire({ questions: [{ header: "ok", options: [{ label: "fine" }] }] }), undefined);
	assert.equal(repairQuestionnaire({}), undefined);
});

test("repairContent touches only tool calls that need it", () => {
	const content: AssistantMessage["content"] = [
		{ type: "text", text: "Planning." },
		{ type: "toolCall", id: "1", name: "todo", arguments: { tasks: [] } } as AssistantMessage["content"][number],
		{ type: "toolCall", id: "2", name: "bash", arguments: { command: "ls" } } as AssistantMessage["content"][number],
	];
	const fix = repairContent(content);
	assert.ok(fix);
	assert.deepEqual(fix.notes, ["todo.action ← create"]);
	assert.equal((fix.content[0] as { text: string }).text, "Planning.");
	assert.deepEqual((fix.content[1] as { arguments: unknown }).arguments, { tasks: [], action: "create" });
	assert.deepEqual((fix.content[2] as { arguments: unknown }).arguments, { command: "ls" });
	assert.deepEqual((content[1] as { arguments: unknown }).arguments, { tasks: [] }, "the original is not mutated");
	assert.equal(repairContent([{ type: "text", text: "plain" }]), undefined);
});

test("edit hint: only when pi reports the missing pair and the echoed arguments contain a whole-content key", () => {
	const error = 'Validation failed for tool "edit":\n  - edits.0.oldText: missing\n  - edits.0.newText: missing\n\nReceived arguments:\n{\n  "path": "a.ts",\n  "edits": [\n    {\n      "newContent": "x"\n    }\n  ]\n}';
	assert.match(editHint(error) ?? "", /replace a whole file, call `write`/);
	assert.equal(editHint('Validation failed for tool "edit":\n  - edits.0.newText: missing\n\nReceived arguments:\n{"edits":[{"oldText":"a"}]}'), undefined, "a genuinely missing newText: nothing to hint");
	assert.equal(editHint("oldText not found in file"), undefined, "a different error");
	assert.equal(editHint("Validation failed for tool \"edit\": edits.0.oldText: missing"), undefined, "no echoed arguments to judge");
});

test("integration: a todo call without action and a long label execute instead of failing validation; an edit slip gets the hint", async () => {
	const steps = () => [
		{ toolCalls: [{ name: "todo", arguments: { tasks: [{ subject: "a" }, { subject: "b" }] } }] },
		{ text: "done" },
	];
	const plain = await startMockZai(steps());
	try {
		const mock = await createMockSession({ server: plain, tools: [todoTool()] });
		await mock.run("plan it");
		assert.match(RESULTS(mock)[0], /^Validation failed for tool "todo"/, "control: pi rejects the call");
		mock.dispose();
	} finally {
		await plain.close();
	}
	const server = await startMockZai([
		{ toolCalls: [{ name: "todo", arguments: { tasks: [{ subject: "a" }, { subject: "b" }] } }] },
		{ toolCalls: [{ name: "ask_user_question", arguments: { questions: [{ question: "Which?", header: "A header that is far too long for a chip", options: [{ label: LONG, description: "d" }, { label: "short", description: "d" }] }] } }] },
		{ toolCalls: [{ name: "edit", arguments: { path: "a.ts", edits: [{ newContent: "x" }] } }] },
		{ text: "done" },
	]);
	const mock = await createMockSession({ server, tools: [todoTool(), askTool(), editTool()], extensionPaths: [REPAIR_EXTENSION] });
	try {
		await mock.run("plan it");
		const results = RESULTS(mock);
		assert.equal(results[0], "create 2", "todo executed with the inferred action");
		assert.deepEqual(JSON.parse(results[1]), [["A header that…", fitLabel(LONG)]], "the questionnaire executed with fitted header and label");
		assert.match(results[2], /^Validation failed for tool "edit"/, "the edit slip still fails — it cannot be repaired");
		assert.match(results[2], /Hint \(pi-kit\).*call `write`/, "but the error carries the hint");
		assert.match(JSON.stringify(server.requests.at(-1)?.body), /Hint \(pi-kit\)/, "and the model sees the hint on its next request");
		const calls = mock.session.sessionManager.getEntries().filter((e) => e.type === "message" && e.message.role === "assistant").flatMap((e) => (e as { message: AssistantMessage }).message.content).filter((c) => c.type === "toolCall");
		assert.deepEqual((calls[0] as { arguments: unknown }).arguments, { tasks: [{ subject: "a" }, { subject: "b" }], action: "create" }, "the transcript shows the repaired call");
	} finally {
		mock.dispose();
		await server.close();
	}
});
