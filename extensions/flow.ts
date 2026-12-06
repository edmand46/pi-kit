/**
 * flow — a dispatcher that runs an approved plan instead of the model. It parses
 * the Tasks table of a plan in .pikit/plans, computes the next wave of rows with
 * disjoint Files (at most 4) and hands the model the exact `subagent` calls: the
 * wave's, then the reviewer's. The model marks rows `done` in the plan's Agent
 * column on the reviewer's `pass`; flow reads them, and writes one thing itself:
 * `status: done` when the last row lands — then lets go of the plan, so no later
 * run pays a `plan_next` for it. `plan_next` is read-only and is the way back
 * after a compaction: everything is recomputed from the file on every call.
 *
 * The active plan is a session entry (`flow.plan`): `/flow <plan>` sets it, a
 * plan the session writes as `approved` sets it by itself, and a reload restores
 * it. While one is active every run's system prompt says so, a text-only turn
 * with a wave ready is continued once per run by a hidden message, and the footer
 * counts the rows done.
 *
 * Layers: the pure functions (no pi runtime; unit-testable) — the plan and its
 * waves, then what flow says to the model and the user — and the runtime at the
 * bottom, registered by the default export.
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { type AgentToolResult } from "@earendil-works/pi-agent-core";
import { parseFrontmatter, type ExtensionContext, type ExtensionAPI, type SessionBoundaryDraft, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

// ---------------------------------------------------------------------------
// A. Pure functions
// ---------------------------------------------------------------------------

export type PlanProblem = { row: number | null; message: string };

export type PlanRow = {
	n: number; name: string; files: string[]; agent: "worker" | "solver" | "self" | null;
	done: boolean; deps: number[]; section: string | null; problems: string[];
};

export type Plan = {
	path: string; name: string | null; status: "draft" | "approved" | "done" | null;
	mode: "agents" | "self" | null; rows: PlanRow[]; problems: PlanProblem[]; context: string | null;
};

export type Wave = {
	ready: number[]; later: number[]; yours: number[]; done: number[];
	blocked: { row: number; reason: string }[];
};

const TABLE_HEADER = ["#", "Task", "Files", "Agent", "Depends on", "Acceptance"];
const NO_TABLE = "no Tasks table (header `| # | Task | Files | Agent | Depends on | Acceptance |`) found";
const SEPARATOR_CELL = /^:?-+:?$/;
const INTEGER = /^\d+$/;
/** Agent cell: whitespace, commas and the dashes people use as separators. */
const AGENT_SPLIT = /[\s,·/—–-]+/;
const NO_DEPS = ["", "—", "–", "-"];
const ANY_HEADING = /^#{1,3}\s/m;
const CONTEXT_HEADING = /^##\s+Context\b/im;
const H2_HEADING = /^##\s/m;

/** The cells of a table line: split on `|`, trimmed, the empty first and last cells dropped. */
function cellsOf(line: string): string[] {
	const cells = line.split("|").map((cell) => cell.trim());
	if (cells[0] === "") cells.shift();
	if (cells[cells.length - 1] === "") cells.pop();
	return cells;
}

function isHeader(cells: string[]): boolean {
	return cells.length === TABLE_HEADER.length && cells.every((cell, i) => cell === TABLE_HEADER[i]);
}

function isSeparator(line: string): boolean {
	const cells = cellsOf(line);
	return cells.length > 0 && cells.every((cell) => SEPARATOR_CELL.test(cell));
}

/** The frontmatter and the body, in pi's reading; a frontmatter that does not parse leaves an empty one. */
function splitFrontmatter(raw: string): { frontmatter: Record<string, unknown>; body: string } {
	const text = raw.replace(/\r\n?/g, "\n");
	try {
		return parseFrontmatter<Record<string, unknown>>(text);
	} catch {
		return { frontmatter: {}, body: text };
	}
}

/**
 * Every `### Task N — <name>` heading: its number in file order, and the body up to the next
 * heading of one to three `#`, trimmed. A number with two sections keeps the first. The dash,
 * en dash, em dash or colon after the number may name the row; the name is not read here.
 */
function findSections(text: string): { numbers: number[]; bodies: Map<number, string> } {
	const numbers: number[] = [];
	const bodies = new Map<number, string>();
	const heading = /^###[ \t]+Task[ \t]+(\d+)(?:[ \t]*[—–:-][ \t]*(.*))?[ \t]*$/gm;
	for (let match = heading.exec(text); match; match = heading.exec(text)) {
		const n = Number(match[1]);
		if (bodies.has(n)) continue;
		const rest = text.slice(match.index + match[0].length);
		const boundary = ANY_HEADING.exec(rest);
		bodies.set(n, (boundary ? rest.slice(0, boundary.index) : rest).trim());
		numbers.push(n);
	}
	return { numbers, bodies };
}

/** The body under `## Context`, up to the next `## ` heading, trimmed; null when absent. */
function findContext(text: string): string | null {
	const match = CONTEXT_HEADING.exec(text);
	if (!match) return null;
	const rest = text.slice(match.index + match[0].length);
	const lineEnd = rest.indexOf("\n");
	const body = lineEnd === -1 ? "" : rest.slice(lineEnd + 1);
	const boundary = H2_HEADING.exec(body);
	return (boundary ? body.slice(0, boundary.index) : body).trim();
}

/**
 * One table row, before the checks that need the other rows: the `#` cell as the row's key
 * (the integer as written, or the raw cell when it is not one), the Agent cell's problems and
 * the Depends on cell's syntax problem. `depsValid` is false when that cell did not parse.
 */
function parseCells(cells: string[]): { key: string; depsValid: boolean; row: PlanRow } {
	const [nCell = "", name = "", filesCell = "", agentCell = "", depsCell = ""] = cells;
	const integer = INTEGER.test(nCell);
	const key = integer ? String(Number(nCell)) : nCell;
	const label = `Task ${key}`;
	const files = filesCell.split(",").map((file) => file.trim().replaceAll("\\", "/")).filter(Boolean);

	let agent: PlanRow["agent"] = null;
	let done = false;
	const problems: string[] = [];
	const tokens = agentCell.split(AGENT_SPLIT).filter(Boolean);
	if (tokens.length === 0) problems.push(`${label}: Agent cell is empty`);
	for (const token of tokens) {
		if (token === "done") done = true;
		else if (token === "worker" || token === "solver" || token === "self") agent ??= token;
		else problems.push(`${label}: unknown agent \`${token}\` (worker | solver | self | done)`);
	}

	const deps: number[] = [];
	let depsValid = true;
	if (!NO_DEPS.includes(depsCell)) {
		const depTokens = depsCell.split(/[,\s]+/).filter(Boolean);
		if (!depTokens.every((token) => INTEGER.test(token))) {
			problems.push(`${label}: Depends on \`${depsCell}\` — only \`—\`, \`1\` or \`1, 2\``);
			depsValid = false;
		}
		deps.push(...depTokens.filter((token) => INTEGER.test(token)).map(Number));
	}

	return { key, depsValid, row: { n: integer ? Number(nCell) : -1, name, files, agent, done, deps, section: null, problems } };
}

/**
 * The plan as flow reads it: frontmatter, the Tasks table, one section per row, the Context,
 * and every problem in the order a reader meets it — table-level ones first, then each row's.
 * A row with a non-integer `#` is kept (blocked) with `n = -1`; it is known by its raw cell.
 */
export function parsePlan(path: string, raw: string): Plan {
	const { frontmatter, body } = splitFrontmatter(raw);
	const status = frontmatter.status;
	const mode = frontmatter.mode;
	const lines = body.split("\n");
	const sections = findSections(body);
	const tableProblems: PlanProblem[] = [];
	const parsed: ReturnType<typeof parseCells>[] = [];

	const headerIndex = lines.findIndex((line) => line.startsWith("|") && isHeader(cellsOf(line)));
	if (headerIndex === -1) {
		tableProblems.push({ row: null, message: NO_TABLE });
	} else {
		let i = headerIndex + 1;
		if (lines[i] !== undefined && isSeparator(lines[i])) i++;
		while (i < lines.length && lines[i].startsWith("|")) parsed.push(parseCells(cellsOf(lines[i++])));
	}

	// The checks that need every row: the row's number against the others, its dependencies against
	// them, and its section. A row's problems read: its `#` (not an integer, duplicate, out of order),
	// its Agent cell, its Depends on cell, then its section.
	const seen = new Set<string>();
	parsed.forEach((entry, index) => {
		const { key, row } = entry;
		const head: string[] = [];
		if (row.n < 0) head.push(`Task ${key}: \`#\` is not an integer`);
		if (seen.has(key)) head.push(`Task ${key}: duplicate row number`);
		seen.add(key);
		if (row.n >= 0 && row.n !== index + 1) head.push(`Task ${key}: out of order (expected ${index + 1})`);
		const tail: string[] = [];
		if (entry.depsValid) {
			for (const x of row.deps) {
				if (x === row.n) tail.push(`Task ${key}: depends on itself`);
				else if (!parsed.some((other) => other.row.n === x)) tail.push(`Task ${key}: depends on unknown row ${x}`);
			}
		}
		const section = row.n >= 0 ? sections.bodies.get(row.n) : undefined;
		if (section === undefined) tail.push(`Task ${key}: no \`### Task ${key} — …\` section in the plan`);
		row.section = section ?? null;
		row.problems = [...head, ...row.problems, ...tail];
	});
	for (const x of sections.numbers) {
		if (!parsed.some((entry) => entry.row.n === x)) tableProblems.push({ row: null, message: `\`### Task ${x}\` section has no row in the table` });
	}

	return {
		path,
		name: typeof frontmatter.name === "string" ? frontmatter.name : null,
		status: status === "draft" || status === "approved" || status === "done" ? status : null,
		mode: mode === "agents" || mode === "self" ? mode : null,
		rows: parsed.map((entry) => entry.row),
		problems: [
			...tableProblems,
			...parsed.flatMap((entry) => entry.row.problems.map((message) => ({ row: entry.row.n, message }))),
		],
		context: findContext(body),
	};
}

/** `x` is a directory prefix of `y`: `src` of `src/a.ts`, `src/` of `src/a.ts`. */
function directoryOf(x: string, y: string): boolean {
	return y.startsWith(x.endsWith("/") ? x : `${x}/`);
}

/** The entry as an anchored pattern: a double star (alone, or before a slash), `*` and `?` are wildcards, the rest is literal. */
function globOf(entry: string): RegExp {
	let source = "";
	for (let i = 0; i < entry.length; i++) {
		const char = entry[i];
		if (char === "*" && entry[i + 1] === "*" && entry[i + 2] === "/") {
			source += "(?:.*/)?";
			i += 2;
		} else if (char === "*" && entry[i + 1] === "*") {
			source += ".*";
			i++;
		} else if (char === "*") source += "[^/]*";
		else if (char === "?") source += "[^/]";
		else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`);
}

/**
 * Whether two Files lists share a file: an equal pair, a directory prefix in either direction,
 * or a glob match in either direction. An empty list overlaps nothing.
 */
export function overlap(a: string[], b: string[]): boolean {
	for (const x of a) {
		for (const y of b) {
			if (x === y) return true;
			if (directoryOf(x, y) || directoryOf(y, x)) return true;
			if (globOf(x).test(y) || globOf(y).test(x)) return true;
		}
	}
	return false;
}

/**
 * What can run now. Done rows are done; a row with a problem is blocked with its problems;
 * a clean row that waits is blocked with the rows it waits for; `self` rows are the model's
 * own; the rest are candidates in ascending order, taken while their Files overlap none of
 * the rows already taken, up to four. The candidates not taken run later.
 */
export function nextWave(plan: Plan): Wave {
	const wave: Wave = { ready: [], later: [], yours: [], done: [], blocked: [] };
	const done = new Set(plan.rows.filter((row) => row.done).map((row) => row.n));
	const candidates: PlanRow[] = [];
	for (const row of plan.rows) {
		if (row.done) {
			wave.done.push(row.n);
		} else if (row.problems.length > 0) {
			wave.blocked.push({ row: row.n, reason: row.problems.join("; ") });
		} else {
			const waiting = row.deps.filter((dep) => !done.has(dep)).sort((x, y) => x - y);
			if (waiting.length > 0) wave.blocked.push({ row: row.n, reason: `waits for Task ${waiting.join(", ")}` });
			else if (row.agent === "self") wave.yours.push(row.n);
			else if (row.agent === "worker" || row.agent === "solver") candidates.push(row);
			else wave.blocked.push({ row: row.n, reason: "no agent (worker | solver | self)" });
		}
	}
	const taken: PlanRow[] = [];
	for (const candidate of candidates.sort((x, y) => x.n - y.n)) {
		if (taken.length < 4 && taken.every((row) => !overlap(candidate.files, row.files))) {
			taken.push(candidate);
			wave.ready.push(candidate.n);
		} else {
			wave.later.push(candidate.n);
		}
	}
	return wave;
}

/** The `subagent` call for the wave, one task per line, the plan as the spec of each. */
export function formatCall(plan: Plan, wave: Wave): string {
	const spec = resolve(plan.path);
	const items = wave.ready.map((n) => {
		const agent = plan.rows.find((row) => row.n === n)?.agent ?? "worker";
		return `\t{ agent: "${agent}", spec: "${spec}", task: "Task ${n}" },`;
	});
	return `subagent({ tasks: [\n${items.join("\n")}\n] })`;
}

/** The reviewer call for the rows listed: one read-only reviewer per row, whatever the row's agent; the plan as the spec of each. */
export function formatReviewCall(plan: Plan, rows: number[]): string {
	const spec = resolve(plan.path);
	const items = rows.map((n) => `\t{ agent: "reviewer", spec: "${spec}", task: "Task ${n}" },`);
	return `subagent({ tasks: [\n${items.join("\n")}\n] })`;
}

/** The one closing line: what to do, or why nothing runs. */
function ending(plan: Plan, wave: Wave): string {
	const total = plan.rows.length;
	if (plan.status === "draft" || plan.status === null) {
		return "The plan is draft — approve it (status: approved) first; nothing to run.";
	}
	if (total === 0) return "The plan has no rows. Nothing to run.";
	if (plan.status === "done" || wave.done.length === total) return `All ${total} rows are done. Nothing to run.`;
	if (plan.mode === "self") {
		// The session does every open, unblocked row itself: the wave's rows and the `self` rows. None → nothing to do now, so no call.
		const head = "Mode: self — do the ready rows yourself in this session.";
		const rows = [...wave.ready, ...wave.yours].sort((x, y) => x - y);
		if (rows.length === 0) return head;
		return [
			`${head} After each row lands, send this with that row alone:`,
			"",
			formatReviewCall(plan, rows),
			"",
			"`pass` → append ` done` to the row's Agent cell; `issues` → fix it yourself, then review it once more; `blocked` → review it yourself from the working tree.",
		].join("\n");
	}
	if (wave.ready.length > 0) {
		return [
			"Call exactly this now, and nothing else in this turn:",
			"",
			formatCall(plan, wave),
			"",
			"After it returns, send exactly this — one reviewer per row of the wave:",
			"",
			formatReviewCall(plan, wave.ready),
			"",
			"Read only each reviewer's `## Verdict`: `pass` → append ` done` to that row's Agent cell; `issues` → send that row's agent one fix-up (task = what is wrong and what the section requires, never `Task N`), then the reviewer call with that row alone; still `issues` → do the row yourself and mark it `self done`; `blocked` or no `## Verdict` → review that row yourself from the working tree. A row that stopped with `## Notes` is not reviewed: fix its section and send it again. Do not read the diffs. A row you did yourself (`Yours`) gets the reviewer call with that row alone once it lands. If you already sent the wave call in this run, do not send it again: send the reviewer call.",
		].join("\n");
	}
	const open = total - wave.done.length;
	const waiting = wave.blocked.map((blocked) => blocked.row).sort((x, y) => x - y);
	if (waiting.length === 0) return `Nothing is ready: ${open} open rows, none of them delegated. Nothing to run.`;
	return `Nothing is ready: ${open} open rows wait on Task ${waiting.join(", ")}. Nothing to run.`;
}

/** The whole text `plan_next` returns: the counters, the wave, what is left, the problems, then the one ending. */
export function formatStatus(plan: Plan, wave: Wave): string {
	const total = plan.rows.length;
	const rowOf = (n: number): PlanRow | undefined => plan.rows.find((row) => row.n === n);
	const open = total - wave.done.length;
	const lines = [
		`Plan: ${plan.name ?? basename(plan.path)} — ${plan.status ?? "no status"}, mode: ${plan.mode ?? "—"}`,
		`Path: ${resolve(plan.path)}`,
		`Rows: ${total} total · ${wave.done.length} done · ${wave.yours.length} yours · ${open} open · ${wave.ready.length} ready now · ${wave.blocked.length} blocked`,
	];
	const ready = wave.ready.map((n) => `Task ${n} — ${rowOf(n)?.name ?? "?"} [${rowOf(n)?.agent ?? "worker"}]`).join(", ");
	if (ready) lines.push(`${plan.mode === "self" ? "Ready" : "Wave"}: ${ready}`);
	if (wave.later.length > 0) lines.push(`Later (files overlap the wave): ${wave.later.map((n) => `Task ${n}`).join(", ")}`);
	if (wave.yours.length > 0) {
		lines.push(`Yours (do them yourself, in order): ${wave.yours.map((n) => `Task ${n} — ${rowOf(n)?.name ?? "?"}`).join(", ")}`);
	}
	if (wave.blocked.length > 0) {
		lines.push(`Blocked: ${wave.blocked.map((blocked) => `Task ${blocked.row} — ${blocked.reason}`).join(", ")}`);
	}
	if (plan.problems.length > 0) lines.push(`Problems:\n${plan.problems.map((problem) => `- ${problem.message}`).join("\n")}`);
	lines.push("", ending(plan, wave));
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// B. The `plan_next` tool
// ---------------------------------------------------------------------------

export interface FlowState {
	/** The active plan, an absolute path; null when none is active. */
	active: string | null;
	/** One nudge per run: a model that ignores it is left alone. */
	nudged: boolean;
	/** The active plan was read from the session's entries. */
	restored: boolean;
}

export function createFlowState(): FlowState {
	return { active: null, nudged: false, restored: false };
}

export interface PlanNextDetails {
	plan: string;
	status: Plan["status"];
	mode: Plan["mode"];
	wave: Wave;
	problems: PlanProblem[];
}

const PlanNextParams = Type.Object({
	plan: Type.Optional(Type.String({ description: "Path to the plan file; default: the active plan" })),
});

/** The plan files under `.pikit/plans` of a directory, by name; none when there is no such directory or file. */
export function planFiles(cwd: string): string[] {
	try {
		const dir = join(cwd, ".pikit", "plans");
		return readdirSync(dir)
			.filter((name) => name.endsWith(".md") && statSync(join(dir, name)).isFile())
			.sort();
	} catch {
		return [];
	}
}

/** The plan files under `.pikit/plans` of a directory as one list for a message; `none` when there is no such file. */
export function planNames(cwd: string): string {
	const names = planFiles(cwd);
	return names.length > 0 ? names.join(", ") : "none";
}

/** The plan at a path, or the message saying why it cannot be read. */
export function readPlan(path: string): { ok: true; raw: string } | { ok: false; message: string } {
	try {
		if (!statSync(path).isFile()) return { ok: false, message: `Plan not found: ${path}` };
		return { ok: true, raw: readFileSync(path, "utf8") };
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return { ok: false, message: `Plan not found: ${path}` };
		return { ok: false, message: `Cannot read the plan ${path}: ${(error as Error).message}` };
	}
}

/** The plan at a path: its text, the parsed plan and its wave; or the message saying why it cannot be read. */
export function loadPlan(path: string): { ok: true; raw: string; plan: Plan; wave: Wave } | { ok: false; message: string } {
	const read = readPlan(path);
	if (!read.ok) return read;
	const plan = parsePlan(path, read.raw);
	return { ok: true, raw: read.raw, plan, wave: nextWave(plan) };
}

// ---------------------------------------------------------------------------
// C. The run, pure: the footer, the prompt section, the nudge, `status: done`
// ---------------------------------------------------------------------------

export const FLOW_COMMAND = "flow";
export const FLOW_STATUS_KEY = "flow";
/** The section's tag in the structured system prompt; pi wraps the section in it. */
export const FLOW_SECTION_TAG = "flow";
/** The session entry that carries the active plan across a reload. */
export const FLOW_PLAN_CUSTOM_TYPE = "flow.plan";
/** The transcript line of a nudge, and the hidden message that continues the run. */
export const FLOW_NUDGE_CUSTOM_TYPE = "flow.nudge";
export const FLOW_CONTINUE_CUSTOM_TYPE = "flow.continue";

/** `.pikit/plans/<name>.md`, as the write or edit tool names it — the rule plan-flow goes by too. */
export function isPlanPath(filePath: unknown): filePath is string {
	return typeof filePath === "string" && /(?:^|[\\/])\.pikit[\\/]plans[\\/][^\\/]+\.md$/.test(filePath);
}

/** The path of the latest `flow.plan` entry; null when there is none or it cannot be read. */
export function restoreActive(entries: ReadonlyArray<SessionEntry>): string | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== FLOW_PLAN_CUSTOM_TYPE) continue;
		const path = (entry.data as { path?: unknown } | undefined)?.path;
		return typeof path === "string" ? path : null;
	}
	return null;
}

/** The plan a `/flow` argument names: a bare name, with or without `.md`, is a file of `.pikit/plans`; anything else is a path from the cwd. */
export function planPathFor(cwd: string, query: string): string {
	if (!query.includes("/")) return resolve(cwd, ".pikit", "plans", query.endsWith(".md") ? query : `${query}.md`);
	return resolve(cwd, query);
}

/** The rows done, as the footer and the prompt count them. */
function doneCount(plan: Plan): number {
	return plan.rows.filter((row) => row.done).length;
}

/** The footer's text while a plan is active: its file name and the rows done, the name alone when the file cannot be read. Undefined when none is active. */
export function statusText(path: string | null, plan: Plan | null): string | undefined {
	if (path === null) return undefined;
	return plan === null ? basename(path) : `${basename(path)} · ${doneCount(plan)}/${plan.rows.length}`;
}

/** The system-prompt section of an active plan: where it is, how far it is, and the loop to follow. */
export function systemSection(path: string, plan: Plan | null): string {
	const progress = plan === null ? "(unreadable)" : `(${plan.status ?? "no status"}, ${doneCount(plan)}/${plan.rows.length} rows done)`;
	return `Flow: the active plan is ${resolve(path)} ${progress}. Before each step call \`plan_next\`; send exactly the calls it returns — the wave, then its reviewer; mark each row \`done\` on the reviewer's \`pass\`. When plan_next says nothing is ready, report and stop. \`/flow off\` deactivates.`;
}

/** Every row is done and the table itself has no problem: the moment flow writes `status: done`. */
export function allDone(plan: Plan): boolean {
	return plan.rows.length > 0 && plan.rows.every((row) => row.done) && plan.problems.every((problem) => problem.row !== null);
}

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---/;
/** `status: …` from the line's start to its end, a CR before the LF left alone. */
const STATUS_LINE = /^status:[^\r\n]*/m;

/** The plan with `status: done` in its frontmatter and the rest byte for byte; unchanged when it has no frontmatter or no such line. */
export function withStatusDone(raw: string): string {
	const match = FRONTMATTER.exec(raw);
	if (!match || !STATUS_LINE.test(match[0])) return raw;
	return raw.slice(0, match.index) + match[0].replace(STATUS_LINE, "status: done") + raw.slice(match.index + match[0].length);
}

/** The hidden message that continues a stalled run: the wave's call, then the reviewer's, then how to read the verdicts. */
export function formatNudge(path: string, plan: Plan, wave: Wave): string {
	return [
		`Flow: the active plan ${resolve(path)} has a wave ready. Call exactly this tool now, and nothing else in this turn:`,
		"",
		formatCall(plan, wave),
		"",
		formatReviewCall(plan, wave.ready),
		"",
		"After it returns, send the reviewer call above and mark each row `done` on the reviewer's `pass`. If you already sent the wave call in this run, do not send it again: send the reviewer call.",
	].join("\n");
}

/** The transcript line of a nudge. */
export function nudgeLine(wave: unknown): string {
	const tasks = Array.isArray(wave) ? wave.map((n) => `Task ${String(n)}`).join(", ") : "";
	return `flow: wave ${tasks || "?"} ready — nudging`;
}

/** An empty wave, for a result that has no plan to compute one from. */
const NO_WAVE: Wave = { ready: [], later: [], yours: [], done: [], blocked: [] };

/** `plan_next`'s result: the text for the model, the parsed facts for anything that reads the details. */
function planNext(path: string): AgentToolResult<PlanNextDetails> {
	const loaded = loadPlan(path);
	if (!loaded.ok) {
		return {
			content: [{ type: "text", text: loaded.message }],
			details: { plan: path, status: null, mode: null, wave: NO_WAVE, problems: [] },
		};
	}
	const { plan, wave } = loaded;
	return {
		content: [{ type: "text", text: formatStatus(plan, wave) }],
		details: { plan: path, status: plan.status, mode: plan.mode, wave, problems: plan.problems },
	};
}

type UiContext = Pick<ExtensionContext, "hasUI" | "ui">;

export default function flow(pi: ExtensionAPI): void {
	const state = createFlowState();
	// The cwd the completions list the plans of: the last one a context carried, or the process's.
	let cwd = process.cwd();

	// The active plan is read from the entries once per factory run: in `session_start`
	// when the TUI emits it, otherwise at the first run — an SDK session without it
	// would otherwise start every run with no plan, whatever the session says.
	const restore = (ctx: Pick<ExtensionContext, "sessionManager">): void => {
		state.active = restoreActive(ctx.sessionManager.getEntries());
		state.restored = true;
	};

	/** The footer: the active plan's file name and rows done; cleared when none is active. */
	const showStatus = (ctx: UiContext): void => {
		if (!ctx.hasUI) return;
		if (state.active === null) {
			ctx.ui.setStatus(FLOW_STATUS_KEY, undefined);
			return;
		}
		const loaded = loadPlan(state.active);
		ctx.ui.setStatus(FLOW_STATUS_KEY, statusText(state.active, loaded.ok ? loaded.plan : null));
	};

	/** A plan becomes the active one: the entry that survives a reload, the state, the footer. */
	const activate = (path: string, ctx: UiContext): void => {
		if (state.active === path) return;
		pi.appendEntry(FLOW_PLAN_CUSTOM_TYPE, { path });
		state.active = path;
		showStatus(ctx);
	};

	/** The plan stops being the active one — by `/flow off`, or by itself once every row has landed (`done`: the plan that did). */
	const deactivate = (ctx: UiContext, done?: string): void => {
		pi.appendEntry(FLOW_PLAN_CUSTOM_TYPE, { path: null, ...(done ? { done } : {}) });
		state.active = null;
		showStatus(ctx);
	};

	pi.on("session_start", (_event, ctx) => {
		cwd = ctx.cwd;
		restore(ctx);
		showStatus(ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		cwd = ctx.cwd;
		if (!state.restored) restore(ctx);
		if (state.active === null) {
			delete event.systemPromptOptions.sections[FLOW_SECTION_TAG];
		} else {
			const loaded = loadPlan(state.active);
			event.systemPromptOptions.sections[FLOW_SECTION_TAG] = systemSection(state.active, loaded.ok ? loaded.plan : null);
		}
		showStatus(ctx);
	});

	// One nudge per run: the counter restarts with every agent loop.
	pi.on("agent_start", () => {
		state.nudged = false;
	});

	pi.on("turn_end", (event, ctx) => {
		if (event.message.role !== "assistant") return undefined;
		const calls = event.message.content.filter((item): item is Extract<typeof item, { type: "toolCall" }> => item.type === "toolCall");
		// Auto-activation: a plan this turn wrote or edited as approved becomes the active one.
		for (const call of calls) {
			if (call.name !== "write" && call.name !== "edit") continue;
			const path = (call.arguments as { path?: unknown }).path;
			if (!isPlanPath(path)) continue;
			const written = resolve(ctx.cwd, path);
			const loaded = loadPlan(written);
			if (loaded.ok && loaded.plan.status === "approved") activate(written, ctx);
		}
		if (state.active === null) return undefined;
		const loaded = loadPlan(state.active);
		if (!loaded.ok) return undefined;
		const { plan, wave } = loaded;
		// The one write to the plan file: the last row landed. The plan then stops being active, so
		// no later run pays a `plan_next` for it; the report of the turn is the completion signal.
		if (plan.status === "approved" && allDone(plan)) {
			writeFileSync(state.active, withStatusDone(loaded.raw));
			deactivate(ctx, state.active);
			return undefined;
		}
		if (plan.status !== "approved" || plan.mode !== "agents") return undefined;
		if (state.nudged || calls.length > 0) return undefined;
		if (wave.ready.length === 0) return undefined;
		state.nudged = true;
		const entries: SessionBoundaryDraft[] = [
			...event.entries,
			{ type: "custom", customType: FLOW_NUDGE_CUSTOM_TYPE, data: { path: state.active, wave: wave.ready } },
			{ type: "custom_message", customType: FLOW_CONTINUE_CUSTOM_TYPE, display: false, content: formatNudge(state.active, plan, wave) },
		];
		return { entries, continue: true };
	});

	pi.registerCommand(FLOW_COMMAND, {
		description: "Flow: /flow <plan> — activate a plan and drive its execution; /flow — status; /flow off — deactivate",
		// An item's value is what the handler takes: a bare name, which it finds under `.pikit/plans`.
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const lower = prefix.toLowerCase();
			const items: AutocompleteItem[] = [];
			if ("off".startsWith(lower)) items.push({ value: "off", label: "off" });
			for (const name of planFiles(cwd)) {
				if (name.toLowerCase().startsWith(lower)) items.push({ value: name.slice(0, -".md".length), label: name });
			}
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			cwd = ctx.cwd;
			const query = args.trim();
			if (query === "") {
				if (state.active === null) {
					ctx.ui.notify(`No active plan. /flow <plan> — plans: ${planNames(ctx.cwd)}`, "info");
				} else {
					const loaded = loadPlan(state.active);
					ctx.ui.notify(loaded.ok ? formatStatus(loaded.plan, loaded.wave) : loaded.message, "info");
				}
				return;
			}
			if (query === "off") {
				deactivate(ctx);
				ctx.ui.notify("flow: off", "info");
				return;
			}
			const path = planPathFor(ctx.cwd, query);
			const loaded = loadPlan(path);
			if (!loaded.ok) {
				ctx.ui.notify(loaded.message, "warning");
				return;
			}
			// A finished plan is not woken up again: it would only put its section back into every run.
			if (loaded.plan.status === "done") {
				ctx.ui.notify(`${loaded.plan.name ?? basename(path)}: status: done — nothing to run. plan_next({ plan }) still answers for it.`, "info");
				return;
			}
			activate(path, ctx);
			ctx.ui.notify(formatStatus(loaded.plan, loaded.wave), "info");
			pi.sendUserMessage(`Flow: the plan ${path} is active. Call plan_next and send exactly what it returns.`, { deliverAs: "followUp" });
		},
	});

	pi.registerEntryRenderer<{ path?: unknown; done?: unknown }>(FLOW_PLAN_CUSTOM_TYPE, (entry, _options, theme) =>
		new Text(
			theme.fg("dim", typeof entry.data?.path === "string" ? `flow: ${entry.data.path}` : typeof entry.data?.done === "string" ? `flow: ${entry.data.done} — all rows done, no longer active` : "flow: off"),
			0,
			0,
		),
	);
	pi.registerEntryRenderer<{ wave?: unknown }>(FLOW_NUDGE_CUSTOM_TYPE, (entry, _options, theme) =>
		new Text(theme.fg("dim", nudgeLine(entry.data?.wave)), 0, 0),
	);

	pi.registerTool<typeof PlanNextParams, PlanNextDetails | undefined>({
		name: "plan_next",
		label: "Plan next",
		description:
			"Read-only status of a plan in .pikit/plans: row counters, the next wave of rows with disjoint Files, the exact subagent call to send, and the table's problems per row. Without `plan`, the active plan (/flow).",
		parameters: PlanNextParams,
		annotations: { readOnlyHint: true },

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const path = params.plan ? resolve(ctx.cwd, params.plan) : state.active;
			if (!path) {
				return { content: [{ type: "text", text: `No active plan and no \`plan\` given. Plans: ${planNames(ctx.cwd)}` }], details: undefined };
			}
			return planNext(path);
		},
	});
}
