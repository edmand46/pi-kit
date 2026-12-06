/**
 * plan-flow: a draft plan written and the turn ended without the execution
 * question → one hidden nudge to ask it. Approved plans, questions already
 * asked and second nudges in the same run are left alone.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createPlanFlowState, isPlanPath, planStatus, PLAN_QUESTION_TEXT, shouldNudge, trackCalls } from "../extensions/plan-flow.ts";
import { createMockSession, type MockSession } from "./helpers/session.ts";
import { startMockZai } from "./helpers/mock-zai-server.ts";

const PLAN_FLOW_EXTENSION = fileURLToPath(new URL("../extensions/plan-flow.ts", import.meta.url));
const DRAFT = "---\nname: demo\nstatus: draft\nmode: agents\n---\n# Demo\n";
const ASK = { toolCalls: [{ name: "ask_user_question", arguments: { questions: [{ question: "Approve?", header: "Run", options: [{ label: "Approve as proposed (Recommended)", description: "run" }, { label: "Not yet", description: "wait" }] }] } }] };

/** A `write` tool that writes, as pi's does, so the flow can read the plan back. */
function writeTool(): ToolDefinition {
	return {
		name: "write",
		label: "Write",
		description: "Write a file.",
		parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } as unknown as ToolDefinition["parameters"],
		execute: async (_id: string, params: unknown) => {
			const { path, content } = params as { path: string; content: string };
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, content);
			return { content: [{ type: "text" as const, text: `wrote ${path}` }], details: {} };
		},
	} as unknown as ToolDefinition;
}

function askTool(): ToolDefinition {
	return {
		name: "ask_user_question",
		label: "Ask",
		description: "Ask.",
		parameters: { type: "object", properties: { questions: { type: "array" } }, required: ["questions"] } as unknown as ToolDefinition["parameters"],
		execute: async () => ({ content: [{ type: "text" as const, text: 'User has answered your questions: "Approve?"="Not yet"' }], details: {} }),
	} as unknown as ToolDefinition;
}

function messages(mock: MockSession): string[] {
	return mock.session.sessionManager.getEntries()
		.filter((e) => e.type === "message" || e.type === "custom_message" || e.type === "custom")
		.filter((e) => e.type !== "message" || e.message.role !== "system")
		.map((e) => (e.type === "custom" ? "custom" : (e as { message?: { role?: string }; customType?: string }).message?.role ?? `custom_message:${(e as { customType?: string }).customType}`));
}

test("a plan path, its status, and the nudge rule", () => {
	assert.equal(isPlanPath("/repo/.pikit/plans/yo-engine.md"), true);
	assert.equal(isPlanPath(".pikit/plans/yo-engine.md"), true);
	assert.equal(isPlanPath(".pikit\\plans\\yo-engine.md"), true, "windows separators");
	assert.equal(isPlanPath("/repo/.pikit/plans/yo-engine.txt"), false);
	assert.equal(isPlanPath("/repo/docs/plans/x.md"), false);
	assert.equal(isPlanPath(undefined), false);
	const dir = join(process.env.TMPDIR ?? "/tmp", "pi-kit-plan-flow");
	mkdirSync(dir, { recursive: true });
	const plan = join(dir, "plan.md");
	writeFileSync(plan, DRAFT);
	assert.equal(planStatus(plan), "draft");
	writeFileSync(plan, DRAFT.replace("status: draft", "status: approved"));
	assert.equal(planStatus(plan), "approved");
	writeFileSync(plan, "# no frontmatter");
	assert.equal(planStatus(plan), undefined);
	assert.equal(planStatus(join(dir, "missing.md")), undefined);

	const state = createPlanFlowState();
	trackCalls(state, [{ name: "bash", arguments: { command: "ls" } }]);
	assert.equal(shouldNudge(state, 0, (p) => p), false, "nothing written");
	trackCalls(state, [{ name: "write", arguments: { path: ".pikit/plans/x.md", content: DRAFT } }]);
	assert.equal(shouldNudge(state, 1, (p) => p), false, "the turn still has tool calls: pi continues anyway");
	assert.equal(state.pendingPlan, ".pikit/plans/x.md");
	trackCalls(state, [{ name: "ask_user_question", arguments: {} }]);
	assert.equal(shouldNudge(state, 0, (p) => p), false, "asked already");
	trackCalls(state, [{ name: "write", arguments: { path: ".pikit/plans/x.md", content: DRAFT } }]);
	assert.equal(shouldNudge(state, 0, () => plan), false, "the file on disk is approved: nothing to ask");
	assert.equal(state.pendingPlan, undefined);
	trackCalls(state, [{ name: "write", arguments: { path: ".pikit/plans/x.md", content: DRAFT } }]);
	writeFileSync(plan, DRAFT);
	assert.equal(shouldNudge(state, 0, () => plan), true, "a draft and silence: nudge");
	assert.equal(shouldNudge(state, 0, () => plan), false, "once per run");
	assert.match(PLAN_QUESTION_TEXT, /ask_user_question/);
});

test("integration: draft plan + a text-only turn → one hidden nudge, the question goes out; approved plan or a question in the same turn → nothing", async () => {
	const plan = (mock: MockSession) => join(mock.cwd, ".pikit", "plans", "demo.md");
	const write = (mock: MockSession, content: string) => ({ toolCalls: [{ name: "write", arguments: { path: plan(mock), content } }] });

	const silent = await startMockZai();
	const mock = await createMockSession({ server: silent, tools: [writeTool(), askTool()], extensionPaths: [PLAN_FLOW_EXTENSION] });
	try {
		silent.setSteps([write(mock, DRAFT), { text: "План записан: .pikit/plans/demo.md, 24 задачи." }, ASK, { text: "Жду." }]);
		await mock.run("запиши план");
		assert.deepEqual(messages(mock), ["user", "assistant", "toolResult", "assistant", "custom", "custom_message:plan-flow.question", "assistant", "toolResult", "assistant"], "write → summary → nudge line + hidden message → question → answer");
		assert.match(JSON.stringify(silent.requests[2].body), /execution question/, "the third request carries the hidden instruction");
		const nudge = mock.session.sessionManager.getEntries().find((e) => e.type === "custom" && e.customType === "plan-flow.nudge") as { data?: { path?: string } } | undefined;
		assert.equal(nudge?.data?.path, plan(mock));
		assert.equal(readFileSync(plan(mock), "utf8"), DRAFT);
	} finally {
		mock.dispose();
		await silent.close();
	}

	const approved = await startMockZai();
	const quiet = await createMockSession({ server: approved, tools: [writeTool(), askTool()], extensionPaths: [PLAN_FLOW_EXTENSION] });
	try {
		approved.setSteps([write(quiet, DRAFT.replace("status: draft", "status: approved")), { text: "Готово." }]);
		await quiet.run("запиши план");
		assert.equal(approved.requests.length, 2, "no nudge for an approved plan");
	} finally {
		quiet.dispose();
		await approved.close();
	}

	const together = await startMockZai();
	const eager = await createMockSession({ server: together, tools: [writeTool(), askTool()], extensionPaths: [PLAN_FLOW_EXTENSION] });
	try {
		together.setSteps([write(eager, DRAFT), ASK, { text: "Жду." }]);
		await eager.run("запиши план и спроси");
		assert.equal(together.requests.length, 3, "write and question in one turn: nothing to nudge");
		assert.equal(eager.session.sessionManager.getEntries().some((e) => e.type === "custom" && e.customType === "plan-flow.nudge"), false);
	} finally {
		eager.dispose();
		await together.close();
	}
});
