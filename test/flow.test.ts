/**
 * flow: `/flow <plan>` activates a plan and the model follows `plan_next` —
 * `1 → (2, 3) → 4` over four runs, the wave's call then the reviewer's, the
 * problems of a broken table, a draft's refusal, `mode: self`; a text-only turn
 * with a wave ready is continued once per run by a hidden message; and when the
 * last row lands, the extension writes `status: done` itself — the only write
 * to the plan file.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { CustomEntry, CustomMessageEntry, SessionEntry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createMockSession, type MockSession } from "./helpers/session.ts";
import { messageText, messagesOf, startMockZai, type MockStep, type MockZaiServer } from "./helpers/mock-zai-server.ts";
import { planNext, planPathFor } from "../extensions/flow.ts";

const FLOW_EXTENSION = fileURLToPath(new URL("../extensions/flow.ts", import.meta.url));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CONTEXT_LINE = "The one context line.";
const NAMES = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf"];

interface Row {
	files: string;
	agent: string;
	deps: string;
}

/** `1 → (2, 3) → 4`: a solver, two workers on disjoint files, a solver after both. */
const CHAIN_ROWS: Row[] = [
	{ files: "a.ts", agent: "solver", deps: "—" },
	{ files: "b.ts", agent: "worker", deps: "1" },
	{ files: "c.ts", agent: "worker", deps: "1" },
	{ files: "d.ts", agent: "solver", deps: "2, 3" },
];

/** CHAIN, then a row without a section, a row that depends on an unknown row, a row with an unknown agent. */
const BROKEN_ROWS: Row[] = [
	...CHAIN_ROWS,
	{ files: "e.ts", agent: "worker", deps: "—" },
	{ files: "f.ts", agent: "worker", deps: "9" },
	{ files: "g.ts", agent: "intern", deps: "—" },
];

/** The rows with ` done` appended to the Agent cell of each number listed. */
function withDone(rows: Row[], ...done: number[]): Row[] {
	return rows.map((row, i) => (done.includes(i + 1) ? { ...row, agent: `${row.agent} done` } : row));
}

/** A plan file: frontmatter, a one-line Context, the Tasks table, a section per number in `sections`. */
function planFile(status: "draft" | "approved", rows: Row[], sections: number[], mode: "agents" | "self" = "agents"): string {
	return [
		"---",
		"name: demo",
		`status: ${status}`,
		`mode: ${mode}`,
		"---",
		"# Demo",
		"",
		"## Context",
		"",
		CONTEXT_LINE,
		"",
		"## Tasks",
		"",
		"| # | Task | Files | Agent | Depends on | Acceptance |",
		"|---|---|---|---|---|---|",
		...rows.map((row, i) => `| ${i + 1} | ${NAMES[i]} | ${row.files} | ${row.agent} | ${row.deps} | it works |`),
		"",
		...sections.flatMap((n) => [`### Task ${n} — ${NAMES[n - 1]}`, "", `Row ${n}, first body line.`, `Row ${n}, second body line.`, ""]),
	].join("\n");
}

/** CHAIN with the listed rows done; no numbers → every row open. */
const chain = (...done: number[]): string => planFile("approved", withDone(CHAIN_ROWS, ...done), [1, 2, 3, 4]);
const BROKEN = planFile("approved", BROKEN_ROWS, [1, 2, 3, 4, 6, 7]);
const DRAFT = planFile("draft", CHAIN_ROWS, [1, 2, 3, 4]);

// ---------------------------------------------------------------------------
// The harness: the tools a script needs, the fixture on disk, and what a run recorded
// ---------------------------------------------------------------------------

/** A `write` tool that writes, as pi's does, so the flow can read the plan back. */
function writeTool(): ToolDefinition {
	return {
		name: "write",
		label: "Write",
		description: "Write a file.",
		parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } as unknown as ToolDefinition["parameters"],
		execute: async (_id: string, params: unknown) => {
			const { path, content } = params as { path: string; content: string };
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, content);
			return { content: [{ type: "text" as const, text: `wrote ${path}` }], details: {} };
		},
	} as unknown as ToolDefinition;
}

/** A session with the flow extension, `plan_next` active alongside the tools given. */
function flowSession(server: MockZaiServer, tools: ToolDefinition[] = []): Promise<MockSession> {
	return createMockSession({ server, tools, extensionPaths: [FLOW_EXTENSION], activeTools: ["plan_next"] });
}

/** The fixture at `.pikit/plans/demo.md` of the session's cwd; the path is returned. */
function writePlan(mock: MockSession, content: string): string {
	const path = join(mock.cwd, ".pikit", "plans", "demo.md");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	return path;
}

/** `plan_next` with no argument — the active plan — then a text-only turn. */
function planNextThenText(id: string): MockStep[] {
	return [{ toolCalls: [{ name: "plan_next", arguments: {}, id }] }, { text: "Волна запущена." }];
}

/** The run's own entries: those appended after the count taken before the prompt. */
async function recordedRun(mock: MockSession, prompt: string): Promise<SessionEntry[]> {
	const before = mock.session.sessionManager.getEntries().length;
	await mock.run(prompt);
	return mock.session.sessionManager.getEntries().slice(before);
}

/** The custom entries of a type, in order. */
function customEntries<T = unknown>(entries: ReadonlyArray<SessionEntry>, customType: string): CustomEntry<T>[] {
	return entries.filter((entry): entry is CustomEntry<T> => entry.type === "custom" && entry.customType === customType);
}

/** The custom messages of a type, in order. */
function customMessages<T = unknown>(entries: ReadonlyArray<SessionEntry>, customType: string): CustomMessageEntry<T>[] {
	return entries.filter((entry): entry is CustomMessageEntry<T> => entry.type === "custom_message" && entry.customType === customType);
}

/** The text of each `plan_next` result among the entries, in order. */
function planNextTexts(entries: ReadonlyArray<SessionEntry>): string[] {
	const texts: string[] = [];
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "plan_next") continue;
		texts.push(entry.message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
	}
	return texts;
}

/** The one `plan_next` result of a run scripted with a single `plan_next` step. */
function thePlanNext(entries: ReadonlyArray<SessionEntry>): string {
	const texts = planNextTexts(entries);
	assert.equal(texts.length, 1, `exactly one plan_next result: ${JSON.stringify(texts)}`);
	return texts[0];
}

/** Every system message of a recorded request, joined: pi may send the sections as a patch after the first message. */
function systemText(server: MockZaiServer, request: number): string {
	return messagesOf(server.requests[request].body, "system")
		.map((message) => messageText(message) ?? JSON.stringify(message))
		.join("\n");
}

/** The frontmatter block of a plan file and the rest. */
function splitFrontmatter(raw: string): { frontmatter: string; body: string } {
	const match = /^---\n[\s\S]*?\n---/.exec(raw);
	assert.ok(match, "a frontmatter block");
	return { frontmatter: match[0], body: raw.slice(match[0].length) };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("planPathFor: a bare name, with or without .md, is a file of .pikit/plans; a slash makes it a path", () => {
	assert.equal(planPathFor("/repo", "flow-v1"), "/repo/.pikit/plans/flow-v1.md");
	assert.equal(planPathFor("/repo", "flow-v1.md"), "/repo/.pikit/plans/flow-v1.md", "the dogfood's open item: a name with .md no longer lands in the cwd's root");
	assert.equal(planPathFor("/repo", ".pikit/plans/flow-v1.md"), "/repo/.pikit/plans/flow-v1.md");
	assert.equal(planPathFor("/repo", "docs/plan.md"), "/repo/docs/plan.md");
});

test("integration: 1 → (2, 3) → 4 — four runs of /flow demo follow plan_next; the file is untouched until the last row lands", async () => {
	const server = await startMockZai();
	const mock = await flowSession(server);
	const plan = writePlan(mock, chain(1));
	try {
		/** One run: the fixture on disk, `/flow demo`, then `plan_next` and a text-only turn. */
		const run = async (fixture: string, id: string): Promise<string> => {
			writePlan(mock, fixture);
			server.setSteps(planNextThenText(id));
			return thePlanNext(await recordedRun(mock, "/flow demo"));
		};

		// Row 1 done: both workers are ready — their files do not overlap.
		const first = await run(chain(1), "plan_next_1");
		assert.match(first, /^Wave:\n  2 worker  Bravo\n  3 worker  Charlie$/m, "one line per row, with its agent");
		assert.match(first, /task: "Task 2"/);
		assert.match(first, /task: "Task 3"/);
		assert.match(first, /^Blocked:\n  Task 4 — waits for Task 2, 3$/m);
		assert.doesNotMatch(first, /^Path:/m, "the path is in the call and in the details, not on its own line");
		// The wave's call, then the reviewer's — the same rows again, one reviewer each — then how to read the verdicts.
		const calls = [...first.matchAll(/^subagent\(\{ tasks: \[\n[\s\S]*?\n\] \}\)/gm)].map((match) => match[0]);
		assert.equal(calls.length, 2, "the wave call, then the reviewer call");
		assert.equal(calls[1], calls[0].replaceAll('agent: "worker"', 'agent: "reviewer"'), "one reviewer per row of the wave, whatever its agent");
		const verdicts = first.slice(first.lastIndexOf(calls[1]) + calls[1].length);
		for (const fact of ["`pass` → append ` done`", "`issues` → send that row's agent one fix-up", "still `issues` → do the row yourself", "`blocked` or no `## Verdict` → review that row yourself", "to `solver` (set the row's Agent cell) when the note names a decision the section left open"]) {
			assert.ok(verdicts.includes(fact), `after the reviewer call: ${fact}`);
		}
		assert.equal(
			customEntries<{ path: string | null }>(mock.session.sessionManager.getEntries(), "flow.plan").at(-1)?.data?.path,
			plan,
			"/flow demo activates the plan by its absolute path",
		);
		assert.match(JSON.stringify(server.requests[0].body), /plan_next/, "the first request after /flow demo carries the system-prompt section");
		assert.match(systemText(server, 0), /<flow>[\s\S]*plan_next[\s\S]*<\/flow>/, "under the section's tag");
		assert.match(systemText(server, 0), /the wave, then its reviewer; mark each row `done` on the reviewer's `pass`/, "the section carries the reviewer flow");
		assert.equal(readFileSync(plan, "utf8"), chain(1), "the run wrote nothing to the plan");

		// Rows 1 and 2 done: row 3 alone — row 4 still waits for row 3.
		const second = await run(chain(1, 2), "plan_next_2");
		assert.match(second, /^Wave:\n  3 worker  Charlie$/m);
		assert.match(second, /task: "Task 3"/);
		assert.doesNotMatch(second, /task: "Task 4"/);
		assert.equal(readFileSync(plan, "utf8"), chain(1, 2), "the run wrote nothing to the plan");

		// Rows 1–3 done: the last row.
		const third = await run(chain(1, 2, 3), "plan_next_3");
		assert.match(third, /^Wave:\n  4 solver  Delta$/m);
		assert.match(third, /task: "Task 4"/);
		assert.equal(readFileSync(plan, "utf8"), chain(1, 2, 3), "the run wrote nothing to the plan");

		// All four done: nothing to run, and the extension closes the plan itself.
		const fourth = await run(chain(1, 2, 3, 4), "plan_next_4");
		assert.match(fourth, /All 4 rows are done\./);
		const after = splitFrontmatter(readFileSync(plan, "utf8"));
		assert.match(after.frontmatter, /^status: done$/m, "the frontmatter says done");
		assert.equal(after.body, splitFrontmatter(chain(1, 2, 3, 4)).body, "the body outside the frontmatter is unchanged");
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: a broken table → the list of problems and the clean wave still ready; a draft → the refusal", async () => {
	const server = await startMockZai();
	const mock = await flowSession(server);
	const plan = writePlan(mock, BROKEN);
	try {
		server.setSteps(planNextThenText("plan_next_1"));
		const broken = thePlanNext(await recordedRun(mock, "/flow demo"));
		assert.match(broken, /^Wave:\n  1 solver  Alpha$/m, "the clean row is the wave");
		assert.match(broken, /task: "Task 1"/);
		assert.match(
			broken,
			/^Blocked:\n  Task 2 — waits for Task 1\n  Task 3 — waits for Task 1\n  Task 4 — waits for Task 2, 3\n  Task 5 — Task 5: no `### Task 5 — …` section in the plan\n  Task 6 — Task 6: depends on unknown row 9\n  Task 7 — Task 7: unknown agent `intern` \(worker \| solver \| self \| done\)$/m,
		);
		assert.match(broken, /^- Task 5: no `### Task 5 — …` section in the plan$/m);
		assert.match(broken, /^- Task 6: depends on unknown row 9$/m);
		assert.match(broken, /^- Task 7: unknown agent `intern` \(worker \| solver \| self \| done\)$/m);
		assert.equal(readFileSync(plan, "utf8"), BROKEN, "the run wrote nothing to the plan");

		writePlan(mock, DRAFT);
		server.setSteps(planNextThenText("plan_next_2"));
		const draftRun = await recordedRun(mock, "/flow demo");
		const draft = thePlanNext(draftRun);
		assert.match(draft, /^The plan is draft — approve it \(status: approved\) first; nothing to run\.$/m);
		assert.doesNotMatch(draft, /task: "/, "no call");
		assert.equal(customEntries(draftRun, "flow.nudge").length, 0, "a draft is not nudged");
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: `mode: self` → the session does the rows itself, with the reviewer call plan_next returns for them", async () => {
	const server = await startMockZai();
	const mock = await flowSession(server);
	/** A `mode: self` plan of one row, `a.ts`, with the agent given. */
	const own = (agent: string): string => planFile("approved", [{ files: "a.ts", agent, deps: "—" }], [1], "self");
	const REVIEW = /^subagent\(\{ tasks: \[\n\t\{ agent: "reviewer", spec: "[^"]+", task: "Task 1" \},\n\] \}\)$/m;
	try {
		/** One run of a fixture: the `plan_next` text, and the run's nudges. */
		const run = async (fixture: string, id: string): Promise<{ text: string; nudges: number }> => {
			writePlan(mock, fixture);
			server.setSteps(planNextThenText(id));
			const entries = await recordedRun(mock, "/flow demo");
			return { text: thePlanNext(entries), nudges: customEntries(entries, "flow.nudge").length };
		};

		// A row written for an agent is the session's own in `mode: self` — reviewed like a delegated one.
		const { text: ready, nudges } = await run(own("worker"), "plan_next_1");
		assert.match(ready, /^Ready:\n  1 worker  Alpha$/m);
		assert.match(ready, /^Mode: self — do the ready rows yourself in this session\. After each row lands, send this with that row alone:$/m);
		assert.match(ready, REVIEW, "the reviewer call, the row alone");
		assert.equal(nudges, 0, "mode: self is not nudged");

		// A `self` row goes through the reviewer the same way.
		const { text: yours } = await run(own("self"), "plan_next_2");
		assert.match(yours, /^Yours \(do them yourself, in order\):\n  1 self     Alpha$/m);
		assert.match(yours, REVIEW);

		// Nothing to do now — the row is blocked: no call, and never an empty one.
		const { text: blocked } = await run(own("intern"), "plan_next_3");
		assert.match(blocked, /^Mode: self — do the ready rows yourself in this session\.$/m);
		assert.doesNotMatch(blocked, /subagent\(/);
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: a text-only turn with a wave ready → one hidden continuation, then the run is left alone", async () => {
	const server = await startMockZai();
	const mock = await flowSession(server);
	const plan = writePlan(mock, chain());
	try {
		server.setSteps([{ text: "Готово" }, { text: "Всё." }, { text: "Конец." }]);
		const entries = await recordedRun(mock, "/flow demo");

		const nudges = customEntries<{ path: string; wave: number[] }>(entries, "flow.nudge");
		assert.equal(nudges.length, 1, "one nudge per run");
		assert.deepEqual(nudges[0]?.data?.wave, [1]);
		assert.equal(nudges[0]?.data?.path, plan);

		const continues = customMessages(entries, "flow.continue");
		assert.equal(continues.length, 1, "one continuation");
		assert.equal(continues[0]?.display, false, "hidden from the user");
		const nudge = String(continues[0]?.content);
		assert.match(nudge, /Call exactly this tool now/);
		assert.match(nudge, /task: "Task 1"/);
		assert.equal(nudge.match(/task: "Task 1"/g)?.length, 2, "the row once in the wave call, once more in the reviewer call");
		assert.match(nudge, /^\t\{ agent: "reviewer", spec: "[^"]+", task: "Task 1" \},$/m);
		assert.match(nudge, /If you already sent the wave call in this run, do not send it again: send the reviewer call\./);

		assert.match(JSON.stringify(server.requests[1]?.body), /Call exactly this tool now/, "the request after the nudge carries it");
		assert.equal(server.requests.length, 2, "the second text-only turn is not continued: the third step is never served");
		assert.equal(readFileSync(plan, "utf8"), chain(), "the run wrote nothing to the plan");
	} finally {
		mock.dispose();
		await server.close();
	}
});

test("integration: the last row landed → the extension writes `status: done` and nothing else, then lets go of the plan", async () => {
	const server = await startMockZai();
	const mock = await flowSession(server, [writeTool()]);
	const plan = writePlan(mock, chain(1, 2, 3));
	try {
		// The model marks row 4 by writing the whole file; the status is still `approved`.
		const landed = chain(1, 2, 3, 4);
		server.setSteps([{ toolCalls: [{ name: "write", arguments: { path: plan, content: landed }, id: "write_1" }] }, { text: "Строка 4 отмечена." }]);
		const entries = await recordedRun(mock, "отметь 4");

		const after = splitFrontmatter(readFileSync(plan, "utf8"));
		assert.match(after.frontmatter, /^status: done$/m, "the extension wrote it at the turn's end");
		assert.equal(after.body, splitFrontmatter(landed).body, "the body outside the frontmatter is unchanged");
		const activations = customEntries<{ path: string | null; done?: string }>(mock.session.sessionManager.getEntries(), "flow.plan");
		assert.equal(activations.at(-2)?.data?.path, plan, "the write activated the plan by itself");
		assert.deepEqual(activations.at(-1)?.data, { path: null, done: plan }, "and the last row landing let go of it");
		assert.equal(customEntries(entries, "flow.nudge").length, 0, "a closed plan has nothing to nudge");
		assert.equal(server.requests.length, 2, "the text-only turn after the write is not continued");

		// No longer active: the next run carries no flow section and owes no `plan_next`.
		server.setSteps([{ text: "ok" }]);
		await recordedRun(mock, "привет");
		assert.doesNotMatch(systemText(server, 2), /<flow>/, "the section is gone once the plan is done");

		// And a finished plan is not woken up again: no entry, no run.
		const activationsBefore = customEntries(mock.session.sessionManager.getEntries(), "flow.plan").length;
		await mock.run("/flow demo");
		assert.equal(customEntries(mock.session.sessionManager.getEntries(), "flow.plan").length, activationsBefore, "a finished plan is not activated again");
		assert.equal(server.requests.length, 3, "and starts no run");
	} finally {
		mock.dispose();
		await server.close();
	}
});

/** The `plan_next` tool as flow registers it. */
async function loadPlanNext(): Promise<ToolDefinition> {
	let tool: ToolDefinition | undefined;
	const pi = new Proxy({} as Record<string, unknown>, {
		get: (_target, key: string) => (key === "registerTool" ? (definition: ToolDefinition) => (tool = definition) : () => () => {}),
	});
	(await import(FLOW_EXTENSION)).default(pi as never);
	assert.ok(tool, "flow registers plan_next");
	return tool;
}

/** `plan_next` on screen: compact by default, the whole text under Ctrl+O, and no reset inside any line. */
test("plan_next renders compact — a heading, the wave one line per row, the call in one line; the whole text under Ctrl+O; no reset in a line", async () => {
	const tool = await loadPlanNext();
	const cwd = mkdtempSync(join(tmpdir(), "pi-kit-flow-"));
	const path = join(cwd, ".pikit", "plans", "demo.md");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, chain(1));
	const theme = { fg: (token: string, text: string) => `\x1b[${token.length}m${text}\x1b[39m`, bold: (text: string) => text };
	const render = (result: unknown, expanded: boolean): string[] =>
		(tool.renderResult as unknown as (result: unknown, options: unknown, theme: unknown, context: unknown) => { render(width: number): string[] })(result, { expanded }, theme, { invalidate() {} }).render(120);
	const plain = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();

	const compactRaw = render(planNext(path), false);
	const compact = compactRaw.map(plain);
	assert.deepEqual(compact, [
		"plan_next demo · approved · 1/4 done · 2 ready · 1 blocked",
		"  wave  2 worker   Bravo",
		"        3 worker   Charlie",
		"  blocked 4 — waits for Task 2, 3",
		"  call   subagent({ tasks: [ 2 items: 2 worker, 3 worker ] })  · ctrl+o to expand",
	]);
	const expandedRaw = render(planNext(path), true);
	const expanded = expandedRaw.map(plain);
	assert.ok(expanded.some((line) => line.startsWith("Plan: demo")), "the whole text under Ctrl+O");
	assert.ok(expanded.some((line) => line.includes("## Verdict")), "wrapped, not cut: the ending's reading of the verdicts is whole");

	// A draft: the ending stands in for the call.
	writeFileSync(path, DRAFT);
	const draftRaw = render(planNext(path), false);
	assert.equal(plain(draftRaw.at(-1) ?? ""), "  The plan is draft — approve it (status: approved) first; nothing to run.");

	// A reset inside a line would drop the tool box's background for the rest of it.
	for (const line of [...compactRaw, ...expandedRaw, ...draftRaw]) {
		assert.ok(!line.includes("\x1b[0m"), `no reset inside a line (${JSON.stringify(plain(line))})`);
	}
});
