/**
 * bottom: the compact layout — under COMPACT_MAX_ROWS rows the chrome is the frame's three rows.
 * The bottom border carries the footer's segments (branch, diff, gauge, cost, session time,
 * clock), whole segments going by priority when the border is narrow; the footer renders no row;
 * and the model tells the extension once per crossing, after the render pass.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { BottomFooter } from "../extensions/bottom/components.ts";
import { COMPACT_MAX_ROWS, DEFAULT_CONFIG } from "../extensions/bottom/config.ts";
import { renderCompactBottomBorder, renderFooterLine } from "../extensions/bottom/render.ts";
import { BottomModel } from "../extensions/bottom/state.ts";

/** A theme that colors nothing, so the lines read as the terminal shows them. */
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
const identity = (text: string) => text;

const SNAPSHOT = {
	modelId: "glm-5.4",
	provider: "zai",
	reasoning: true,
	thinking: "high",
	contextPercent: 34,
	contextWindow: 1_000_000,
	usage: { input: 12_300, output: 4_100, cost: 0.042, cacheHitRate: 82 },
	tpsLast: 30,
	tpsAverage: 28,
	streamingAnswer: false,
	working: false,
	compacting: false,
	tools: [],
	lastTool: undefined,
	toolSuccess: 0,
	toolFailure: 0,
	turnCount: 3,
	lastTurnMs: 1_200,
	sessionElapsedMs: 12 * 60_000 + 4_000,
	sessionName: "my session",
	pending: false,
	branch: "main",
	git: { isRepo: true, changed: 2, untracked: 1, ahead: 1, behind: 2, added: 142, removed: 38 },
	cwd: `${process.env.HOME}/project`,
	clock: { time: "10:42", peak: false, windows: "04–07, 09–13" },
};

/** A model as the renderers see it: a snapshot, the config and, with statuses, the footer data. */
function modelWith(overrides: Record<string, unknown> = {}, statuses?: Record<string, string>): BottomModel {
	return {
		config: DEFAULT_CONFIG,
		snapshot: () => ({ ...SNAPSHOT, ...overrides }),
		footerData: statuses ? { getExtensionStatuses: () => new Map(Object.entries(statuses)) } : undefined,
	} as unknown as BottomModel;
}

/** Points the agent directory at a fresh temp dir, so ~/.pi/agent/bottom.json does not leak in. */
function isolatedModel(): { model: BottomModel; restore(): void } {
	const saved = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-kit-bottom-"));
	const pi = new Proxy({} as Record<string, unknown>, { get: () => () => undefined }) as unknown as ExtensionAPI;
	return {
		model: new BottomModel(pi),
		restore() {
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
		},
	};
}

const tui = (rows: number) => ({ terminal: { rows, columns: 159 } }) as unknown as TUI;
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

test("compact bottom border: the branch, the diff, the gauge, the cost and the cwd on the left, the session time and the clock on the right", () => {
	const line = renderCompactBottomBorder(modelWith(), theme, identity, 159, 0);
	assert.match(
		line,
		/^╰─ main\* ↑1 ↓2 · ±3 · \+142 -38 · ctx 34% ███░░░░░ · \$0\.042 · ~\/project ─+ 12m 04s · my session · 10:42 ☾ off-peak · ⏱ 04–07, 09–13 ─╯$/,
	);
	assert.equal(visibleWidth(line), 159, "the border fills the width exactly");
	assert.doesNotMatch(line, /t\/s|↑12\.3k|⟳ 82%/, "tokens, speed and cache belong to the tall layout");
});

test("compact bottom border: when the border is narrow, whole segments go by priority — the gauge and the clock are the last to go", () => {
	const sixty = renderCompactBottomBorder(modelWith(), theme, identity, 60, 0);
	assert.match(sixty, /^╰─ main\* ↑1 ↓2 · ctx 34% ███░░░░░ ─+ 10:42 ☾ off-peak ─╯$/);
	assert.equal(visibleWidth(sixty), 60);
	assert.doesNotMatch(sixty, /12m 04s|my session|\+142|~\/project|\$0\.042|04–07/, "the windows, the diff, the cwd, the session and the cost went first");

	const forty = renderCompactBottomBorder(modelWith(), theme, identity, 40, 0);
	assert.match(forty, /^╰─ ctx 34% ███░░░░░ ─+╯$/);
	assert.equal(visibleWidth(forty), 40);
});

test("compact bottom border: more lines below are named on the right, and extension statuses ride there too", () => {
	const hidden = renderCompactBottomBorder(modelWith(), theme, identity, 159, 3);
	assert.match(hidden, /─ ↓ 3 more · 12m 04s · /);
	const statuses = renderCompactBottomBorder(modelWith({}, { subagent: "2 running" }), theme, identity, 159, 0);
	assert.match(statuses, /~\/project ─+ 2 running · 12m 04s · /);
});

test("compact: on with the frame under the threshold, off at it, off without the frame, and off until the terminal is known", () => {
	const { model, restore } = isolatedModel();
	try {
		model.config.frameEditor = true;
		assert.equal(model.compact, false, "no component has run yet: tall, so a session that never draws never folds");
		model.tui = tui(COMPACT_MAX_ROWS - 1);
		assert.equal(model.compact, true);
		model.tui = tui(COMPACT_MAX_ROWS);
		assert.equal(model.compact, false, "the threshold itself is tall");
		model.tui = tui(42);
		model.config.frameEditor = false;
		assert.equal(model.compact, false, "pi's own editor has no frame to fold into");
	} finally {
		restore();
	}
});

test("the footer renders no row in the compact layout and one otherwise", () => {
	const model = {
		compact: true,
		config: DEFAULT_CONFIG,
		snapshot: () => SNAPSHOT,
		refreshGit() {},
		requestRender() {},
	} as unknown as BottomModel;
	const footerData = {
		getGitBranch: () => null,
		getExtensionStatuses: () => new Map<string, string>(),
		onBranchChange: () => () => {},
	} as unknown as ReadonlyFooterDataProvider;
	const footer = new BottomFooter(model, theme, footerData);
	assert.deepEqual(footer.render(159), [], "its segments ride the frame's bottom border instead");
	(model as { compact: boolean }).compact = false;
	assert.equal(footer.render(159).length, 1);
});

test("noteLayout tells the extension once per crossing, after the render pass", async () => {
	const { model, restore } = isolatedModel();
	try {
		model.config.frameEditor = true;
		let told = 0;
		model.onLayoutChange = () => told++;
		model.tui = tui(46);
		model.noteLayout();
		await tick();
		assert.equal(told, 1, "the first render tells it once");
		model.noteLayout();
		await tick();
		assert.equal(told, 1, "not again on the same layout");
		model.tui = tui(42);
		model.noteLayout();
		assert.equal(told, 1, "never during the render pass: the extension swaps a widget");
		await tick();
		assert.equal(told, 2);
	} finally {
		restore();
	}
});

test("the footer line still drops by priority when narrow: the gauge outlives the clock", () => {
	const line = renderFooterLine(modelWith(), theme, 12);
	assert.match(line, /^ctx 34%/);
	assert.doesNotMatch(line, /10:42|t\/s/);
	assert.ok(visibleWidth(line) <= 12);
});
