/**
 * Subagent: a `task: "Task N"` sent with a plan `spec` expands into the
 * plan's `### Task N — …` section plus its Context — as a pure function, and
 * through the tool end to end: a reference to a missing section fails the
 * whole call before any child is spawned, and a real `pi` child receives the
 * section verbatim in its prompt.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { expandPlanTask } from "../../extensions/subagent/index.ts";
import { createMockSession, MOCK_API_KEY } from "../helpers/session.ts";
import { lastMessageText, startMockZai, type MockStep } from "../helpers/mock-zai-server.ts";

const SUBAGENT_EXTENSION = fileURLToPath(new URL("../../extensions/subagent/index.ts", import.meta.url));

const CONTEXT_LINE = "The one context line.";
const FIRST_BODY = "First body line one.\nFirst body line two.";
const SECOND_BODY = "Second body line one.\nSecond body line two.";
const PLAN = `---
name: demo
status: approved
mode: agents
---

## Context

${CONTEXT_LINE}

## Tasks

| # | Task | Files | Agent | Depends on | Acceptance |
|---|---|---|---|---|---|
| 1 | First | a.ts | solver | — | it works |
| 2 | Second | b.ts | worker | 1 | it works |

### Task 1 — First

${FIRST_BODY}

### Task 2 — Second

${SECOND_BODY}
`;
/** A plan without a Context, and a section whose heading has no name. */
const BARE_PLAN = `---
name: bare
status: approved
mode: agents
---

## Tasks

| # | Task | Files | Agent | Depends on | Acceptance |
|---|---|---|---|---|---|
| 1 | Only | a.ts | solver | — | it works |

### Task 1

${FIRST_BODY}
`;

const tmp = mkdtempSync(join(tmpdir(), "pi-kit-plan-section-"));
const planPath = join(tmp, "demo.md");
const barePath = join(tmp, "bare.md");
writeFileSync(planPath, PLAN);
writeFileSync(barePath, BARE_PLAN);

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

test("expandPlanTask: a `Task N` reference becomes the plan's section and its Context, verbatim", () => {
	const expanded = expandPlanTask(planPath, "Task 2", tmp);
	assert.ok(expanded, "a reference with a spec expands");
	assert.ok(expanded.startsWith("Task 2 — Second"), `the heading names the section: ${JSON.stringify(expanded)}`);
	assert.ok(expanded.includes(SECOND_BODY), "the section body, verbatim");
	assert.ok(expanded.includes(`Context (from the plan):\n${CONTEXT_LINE}`), "the Context follows under its label");
	assert.equal(expanded, `Task 2 — Second\n\n${SECOND_BODY}\n\nContext (from the plan):\n${CONTEXT_LINE}`, "the whole text, in order");
	assert.equal(expandPlanTask("demo.md", "Task 1", tmp), `Task 1 — First\n\n${FIRST_BODY}\n\nContext (from the plan):\n${CONTEXT_LINE}`, "a spec relative to the cwd");
	assert.equal(expandPlanTask(planPath, " Task 1 ", tmp)?.startsWith("Task 1 — First"), true, "the reference is trimmed");
});

test("expandPlanTask: no Context part without one; a nameless heading reads `from the plan`", () => {
	const expanded = expandPlanTask(barePath, "Task 1", tmp);
	assert.equal(expanded, `Task 1 — from the plan\n\n${FIRST_BODY}`);
	assert.equal(expanded?.includes("Context (from the plan):"), false);
});

test("expandPlanTask: anything but an exact `Task N`, or no spec, is no reference", () => {
	assert.equal(expandPlanTask(planPath, "Task 2: add the missing test", tmp), undefined, "a fix-up text is never expanded");
	assert.equal(expandPlanTask(undefined, "Task 2", tmp), undefined);
	assert.equal(expandPlanTask(planPath, "Task 2 — Second", tmp), undefined);
	assert.equal(expandPlanTask(planPath, "", tmp), undefined);
});

test("expandPlanTask: a reference to a section the plan lacks is an error", () => {
	assert.throws(() => expandPlanTask(planPath, "Task 9", tmp), /has no `### Task 9` section/);
	assert.throws(() => expandPlanTask(join(tmp, "nope.md"), "Task 1", tmp), /Spec not found/);
});

test("integration: a `Task N` with no such section fails the call before any child is spawned", { timeout: 90_000 }, async () => {
	const { server, mock, close } = await realChildren([
		{ toolCalls: [{ name: "subagent", arguments: { tasks: [{ agent: "worker", spec: planPath, task: "Task 9" }] } }] },
		{ text: "the plan needs that section first" },
	]);
	try {
		await mock.run("have a worker do task 9");
		assert.deepEqual(server.requests.map((r) => r.body.model), ["glm-5.4", "glm-5.4"], "only the main model talked: no child was spawned");
		const toolResult = mock.session.messages.find((m) => m.role === "toolResult");
		const content = JSON.stringify(toolResult?.content);
		assert.match(content, /has no `### Task 9` section/);
		assert.ok(content.includes(planPath), `the error names the plan: ${content}`);
		assert.equal((toolResult as { isError?: boolean })?.isError, true);
	} finally {
		await close();
	}
});

test("integration: a `Task N` reference reaches the child as the section and its Context", { timeout: 90_000 }, async () => {
	const { server, mock, close } = await realChildren([
		{ toolCalls: [{ name: "subagent", arguments: { tasks: [{ agent: "worker", spec: planPath, task: "Task 1" }] } }] },
		{ text: "## Report\nFirst done." },
		{ text: "The worker is done." },
	]);
	try {
		await mock.run("have a worker do task 1");
		assert.equal(server.requests.length, 3, "main → child → main");
		const child = server.requests[1];
		assert.equal(child.body.model, "glm-5.3-flash", "the child is the worker's");
		const prompt = lastMessageText(child.body) ?? "";
		assert.ok(prompt.startsWith(`Spec: ${planPath}\n\nTask: Task 1 — First\n`), `the prompt carries the heading: ${JSON.stringify(prompt)}`);
		assert.ok(prompt.includes(FIRST_BODY), "the section body, verbatim");
		assert.ok(prompt.endsWith(`Context (from the plan):\n${CONTEXT_LINE}`), "the Context closes the prompt");
		assert.match(mock.session.getLastAssistantText() ?? "", /worker is done/);
		const result = mock.session.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "subagent");
		const details = (result as { message?: { details?: { results?: Array<{ task?: string }> } } } | undefined)?.message?.details;
		assert.match(String(details?.results?.[0]?.task ?? ""), /^Task 1 — First\n/, "the row's title is the section's heading, not the bare reference");
	} finally {
		await close();
	}
});
