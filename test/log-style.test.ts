/**
 * log-style: the codemode row and the diffs under edit and write, through the
 * renderer the extension registers — the call component's lines, with the theme
 * reduced to plain text and pi's diff colors stripped.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import logStyle from "../extensions/log-style.ts";

type Resolver = (toolName: string, next: () => unknown) => { renderCall: Function; renderResult: Function };
type Row = { render(width: number): string[] };

const ANSI = /\[[0-9;]*m/g;
const plain = (line: string): string => line.replace(ANSI, "");
const theme = { fg: (_token: string, text: string) => text, bold: (text: string) => text };

function load(): { renderer: (tool: string) => { renderCall: Function; renderResult: Function }; hooks: Record<string, Function[]> } {
	let resolver: Resolver | undefined;
	const hooks: Record<string, Function[]> = {};
	const pi = {
		on(event: string, handler: Function) {
			(hooks[event] ??= []).push(handler);
		},
		registerToolRenderer(candidate: Resolver) {
			resolver = candidate;
		},
	} as unknown as ExtensionAPI;
	logStyle(pi);
	assert.ok(resolver, "the extension registers a tool renderer");
	return { renderer: (tool) => resolver!(tool, () => { throw new Error(`next for ${tool}`); }) as { renderCall: Function; renderResult: Function }, hooks };
}

type Options = { args: Record<string, unknown>; result?: unknown; expanded?: boolean; isPartial?: boolean; isError?: boolean; durationMs?: number; toolCallId?: string; executionStarted?: boolean; cwd?: string };

/** The call component's lines after the result, if any, is in. */
function lines(renderer: { renderCall: Function; renderResult: Function }, options: Options): string[] {
	const context = {
		state: {},
		args: options.args,
		cwd: options.cwd ?? "/work",
		outputPad: 0,
		expanded: options.expanded ?? false,
		isPartial: options.isPartial ?? false,
		isError: options.isError ?? false,
		durationMs: options.durationMs,
		toolCallId: options.toolCallId ?? "c1",
		executionStarted: options.executionStarted ?? true,
		argsComplete: true,
	};
	const component = renderer.renderCall(options.args, theme, context) as Row;
	if (options.result !== undefined) renderer.renderResult(options.result, { expanded: context.expanded, isPartial: context.isPartial }, theme, context);
	return component.render(120).map(plain);
}

const CALLS = [
	{ name: "read", args: '{"path":"a.ts"}', status: "ok", durationMs: 12 },
	{ name: "read", args: '{"path":"b.ts"}', status: "ok", durationMs: 15 },
	{ name: "bash", args: '{"command":"npm test"}', status: "error", durationMs: 1_200, error: "exit 1" },
];
const CODE = '// @options: {"max_output_tokens": 10000}\nconst a = await tools.read({ path: "a.ts" });\nreturn a.length;';
const HEADER = "Script completed\nWall time 1.4 seconds\nOutput:\n";

test("codemode: a running script shows its live call statuses and the elapsed time", () => {
	const { renderer } = load();
	const running = lines(renderer("codemode"), { args: { code: CODE }, result: { content: [], details: { calls: [{ name: "read", status: "ok" }, { name: "bash", status: "running" }] } }, isPartial: true, durationMs: undefined });
	assert.equal(running[0], "○ Codemode read ✓ · bash … · 0.0s");
	const waiting = lines(renderer("codemode"), { args: { code: CODE }, executionStarted: false });
	assert.equal(waiting[0], "○ Codemode 3-line script");
});

test("codemode: a finished script shows what it called, how long, how much it printed, and its first output line", () => {
	const { renderer } = load();
	const done = lines(renderer("codemode"), { args: { code: CODE }, result: { content: [{ type: "text", text: HEADER }, { type: "text", text: "42\nmore" }], details: { calls: CALLS } }, durationMs: 1_400 });
	assert.equal(done[0], "● Codemode read ×2 · bash · 1.4s · 2 lines");
	assert.equal(done[1], "  42");
	assert.equal(done.length, 2, "no script in the collapsed row");
});

test("codemode: a failed script names the error, and expand shows the script, every call and the full output", () => {
	const { renderer } = load();
	const result = { content: [{ type: "text", text: "Script failed\nWall time 2.0 seconds\nOutput:\n" }, { type: "text", text: "Script error:\nTypeError: tools.read is not a function\n\nTool calls made before the failure (they are not undone): read (ok)" }], details: { calls: CALLS } };
	const failed = lines(renderer("codemode"), { args: { code: CODE }, result, isError: true, durationMs: 2_000 });
	assert.equal(failed[0], "● Codemode read ×2 · bash · 2.0s · 4 lines · failed");
	assert.equal(failed[1], "  TypeError: tools.read is not a function");
	const expanded = lines(renderer("codemode"), { args: { code: CODE }, result, isError: true, durationMs: 2_000, expanded: true });
	assert.deepEqual(expanded.slice(1, 4), ['  // @options: {"max_output_tokens": 10000}', '  const a = await tools.read({ path: "a.ts" });', "  return a.length;"], "the script first");
	assert.deepEqual(expanded.slice(4, 7), ["  ✓ read {\"path\":\"a.ts\"} 12ms", "  ✓ read {\"path\":\"b.ts\"} 15ms", "  ✗ bash {\"command\":\"npm test\"} 1.2s"], "then the nested calls");
	assert.equal(expanded[7], "      exit 1", "a call's error under it");
	assert.ok(expanded.includes("  Script error:"), "the full output at the end");
});

test("edit: the diff is in the row, its first ten lines; expand shows the whole of it", () => {
	const { renderer } = load();
	const diff = [" 10 const a = 1;", "-11 const b = 2;", "+11 const b = 3;", " 12 const c = 4;"].join("\n");
	const row = lines(renderer("edit"), { args: { path: "/work/src/x.ts", edits: [] }, result: { content: [{ type: "text", text: "Successfully replaced 1 block(s) in src/x.ts." }], details: { diff } } });
	assert.equal(row[0], "● Edit src/x.ts · +1 −1");
	assert.deepEqual(row.slice(1), ["   10 const a = 1;", "  -11 const b = 2;", "  +11 const b = 3;", "   12 const c = 4;"]);
	const long = Array.from({ length: 30 }, (_, index) => `+${index + 1} line ${index + 1};`).join("\n");
	const capped = lines(renderer("edit"), { args: { path: "x.ts" }, result: { content: [], details: { diff: long } } });
	assert.equal(capped.length, 12, "the header, ten diff lines and the count of the rest");
	assert.equal(capped[11], "  … 20 more lines");
	const expanded = lines(renderer("edit"), { args: { path: "x.ts" }, result: { content: [], details: { diff: long } }, expanded: true });
	assert.equal(expanded.length, 31);
});

test("write: an overwritten file is diffed against the content the tool_call hook snapshotted; a new file shows its size", async () => {
	const { renderer, hooks } = load();
	const hook = hooks.tool_call?.[0];
	assert.ok(hook, "the extension listens to tool_call");
	const before = "const a = 1;\nconst b = 2;\n";
	const call = { type: "tool_call", toolName: "write", toolCallId: "w1", input: { path: "src/x.ts", content: "const a = 1;\nconst b = 3;\n" } } as unknown as ToolCallEvent;
	const ctx = { cwd: "/work" } as never;
	// No snapshot yet: the row shows the size alone.
	assert.equal(lines(renderer("write"), { args: call.input, toolCallId: "w1" })[0], "○ Write src/x.ts · 2 lines");
	// A snapshot means a diff, consumed once the result is in.
	(await hook(call, ctx)) as void;
	// The file does not exist on disk here, so the hook recorded a new file.
	let row = lines(renderer("write"), { args: call.input, toolCallId: "w1", result: { content: [], details: undefined } });
	assert.equal(row[0], "● Write src/x.ts · 2 lines · new file");
	// With content on disk the same hook yields a diff.
	const { writeFileSync, mkdtempSync } = await import("node:fs");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join("/tmp", "pi-kit-log-style-"));
	const path = join(dir, "x.ts");
	writeFileSync(path, before);
	const second = { ...call, toolCallId: "w2", input: { ...call.input, path } } as unknown as ToolCallEvent;
	(await hook(second, ctx)) as void;
	row = lines(renderer("write"), { args: second.input, toolCallId: "w2", result: { content: [], details: undefined } });
	assert.equal(row[0], `● Write ${path} · +1 −1`);
	assert.equal(row.length, 4);
	assert.equal(row[2], "  -2 const b = 2;");
	assert.equal(row[3], "  +2 const b = 3;");
});

/** The resolver with a `next` of one's own: what a tool with a renderer of its own would get. */
function loadWith(next: () => unknown): { renderer: (tool: string) => { renderCall: Function; renderResult: Function } } {
	let resolver: Resolver | undefined;
	const pi = {
		on() {},
		registerToolRenderer(candidate: Resolver) {
			resolver = candidate;
		},
	} as unknown as ExtensionAPI;
	logStyle(pi);
	assert.ok(resolver, "the extension registers a tool renderer");
	return { renderer: (tool) => resolver!(tool, next) as { renderCall: Function; renderResult: Function } };
}

test("a tool with no renderer of its own gets the kit's row: its title, its arguments in a word, its result read as markdown", () => {
	const { renderer } = loadWith(() => undefined);
	const shown = lines(renderer("mcp__playwright__browser_take_screenshot"), {
		args: { filename: "final-c.png", scale: "css", type: "png" },
		result: {
			content: [
				{
					type: "text",
					text: "### Result\n- [Screenshot of viewport](./final-c.png)\n### Ran Playwright code\n```js\n// Screenshot viewport and save it as ./final-c.png\nawait page.screenshot({ path: \"./final-c.png\" });\n```",
				},
			],
		},
		durationMs: 1_200,
	});
	assert.deepEqual(shown, [
		"● playwright/browser_take_screenshot filename=final-c.png scale=css type=png · 1.2s",
		"  Result",
		"  • Screenshot of viewport (./final-c.png)",
		"  Ran Playwright code",
		"  // Screenshot viewport and save it as ./final-c.png",
		'  await page.screenshot({ path: "./final-c.png" });',
	], "no ### and no fences: headings, links and code read as what they are");

	// A long argument in a word; many result lines capped until expanded.
	const code = "async () => {\n  const p = window.__pond;\n  return p.sim.frames;\n}";
	const many = { content: [{ type: "text", text: Array.from({ length: 14 }, (_, i) => `"k${i}": ${i},`).join("\n") }] };
	const evaluate = lines(renderer("mcp__playwright__browser_evaluate"), { args: { function: code }, result: many, durationMs: 1_000 });
	assert.equal(evaluate[0], "● playwright/browser_evaluate function=… (4 lines) · 1.0s");
	assert.equal(evaluate.length, 1 + 10 + 1, "ten lines, then the count");
	assert.equal(evaluate.at(-1), "  … 4 more lines");
	assert.equal(lines(renderer("mcp__playwright__browser_evaluate"), { args: { function: code }, result: many, expanded: true }).length, 1 + 14, "expanded: all of it");

	// An image result: counted, not an empty box. A failure: the first line in the row, `failed` in the facts.
	const shot = lines(renderer("mcp__playwright__browser_take_screenshot"), { args: {}, result: { content: [{ type: "image", data: "…", mimeType: "image/png" }] }, durationMs: 300 });
	assert.deepEqual(shot, ["● playwright/browser_take_screenshot · 0.3s · 1 image"]);
	const failed = lines(renderer("web_fetch"), { args: { url: "x" }, result: { content: [{ type: "text", text: "ENOENT: no such host" }] }, isError: true, durationMs: 10 });
	assert.deepEqual(failed, ["● web_fetch url=x · 0.0s · failed", "  ENOENT: no such host"], "the time and `failed` in the facts, the error's first line as the detail, once");
});

test("a tool with a renderer of its own keeps it; the styled tools never ask", () => {
	const own = { renderResult: () => {} };
	const { renderer } = loadWith(() => own);
	assert.equal(renderer("subagent"), own, "next() wins for a tool with its own renderer");
	assert.equal((renderer("read") as { renderShell?: string }).renderShell, "self", "a styled tool gets the kit's shell");
	// The dialog package draws a preview in the transcript; the kit's one line shadows it.
	assert.equal((renderer("ask_user_question") as { renderShell?: string }).renderShell, "self", "ask_user_question is shadowed, next never asked");
});

test("ask_user_question is one line: the header and the option count while the dialog is open, the answers once it closes", () => {
	const { renderer } = loadWith(() => ({ renderResult: () => {} }));
	const args = {
		questions: [
			{
				header: "Что исправить",
				question: "Что исправить сейчас? Отметьте нужное.",
				multiSelect: true,
				options: [{ label: "Баги Gateway + C#" }, { label: "Nil-check Storage" }, { label: "Комментарии" }, { label: "11 одиночных хелперов" }],
			},
		],
	};
	assert.deepEqual(lines(renderer("ask_user_question"), { args }), ["○ Ask Что исправить · 4 options"], "no box, no padding: one line while it waits");
	const result = {
		content: [{ type: "text", text: 'User has answered your questions: "Что исправить сейчас?"="Баги Gateway + C#, Комментарии". You can now continue with the user\'s answers in mind.' }],
		details: { answers: [{ kind: "multi", selected: ["Баги Gateway + C#", "Комментарии"], answer: "", questionIndex: 0 }], cancelled: false },
	};
	assert.deepEqual(lines(renderer("ask_user_question"), { args, result, durationMs: 379_000 }), ["● Ask Что исправить → Баги Gateway + C#, Комментарии · 379s"]);
	const declined = { content: [{ type: "text", text: "User declined to answer questions" }], details: { answers: [], cancelled: true } };
	assert.deepEqual(lines(renderer("ask_user_question"), { args, result: declined, durationMs: 1_000 }), ["● Ask Что исправить → declined · 1.0s"]);
	const two = { questions: [{ header: "A", question: "a?", options: [{ label: "x" }, { label: "y" }] }, { header: "B", question: "b?", options: [{ label: "z" }] }] };
	assert.equal(lines(renderer("ask_user_question"), { args: two, expanded: true, result: { ...result, details: { answers: [{ kind: "option", answer: "x" }, { kind: "custom", answer: "свой текст" }] } }, durationMs: 10 })[0], "● Ask 2 questions → x · свой текст · 0.0s");
});
