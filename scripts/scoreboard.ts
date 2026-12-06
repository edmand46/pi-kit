/**
 * scoreboard — what a plan run cost and where it stumbled, read from the session transcript alone:
 * `node scripts/scoreboard.ts <session.jsonl>`, or `--latest` for the newest session of this
 * directory. Reads only; writes nothing.
 *
 * The grill: rounds, questions, the user's time in forms, the explorer's facts. The plan: rows,
 * agents, marks. The run: `subagent` calls single or batched, fix-ups, the review per row, turns
 * that ended in text, nudges, compactions, wall, child tokens. The grill ends at the first write of
 * a `.pikit/plans/` file; everything after is the run.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

interface Entry {
	type: string;
	timestamp?: string;
	customType?: string;
	message?: Message;
}

interface Message {
	role?: string;
	content?: Content[];
	toolName?: string;
	toolCallId?: string;
	isError?: boolean;
	durationMs?: number;
	details?: SubagentDetails;
}

type Content = { type: "text"; text: string } | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> } | { type: string };

interface SubagentDetails {
	mode?: string;
	results?: Child[];
}

interface Child {
	agent?: string;
	task?: string;
	status?: string;
	usage?: Usage;
	calls?: unknown[];
}

interface Usage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cost?: number;
	turns?: number;
}

interface ToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	at?: string;
}

const PLAN_DIR = ".pikit/plans/";

function load(file: string): Entry[] {
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			try {
				return JSON.parse(line) as Entry;
			} catch {
				return undefined;
			}
		})
		.filter((e): e is Entry => !!e);
}

/** The newest-started session of the project directory: pi keeps them under `~/.pi/agent/sessions/--<cwd with / as ->--/`, named by start time. */
function latest(projectDir: string): string | undefined {
	const name = "--" + projectDir.split("/").slice(1).join("-") + "--";
	const dir = join(homedir(), ".pi/agent/sessions", name);
	if (!existsSync(dir)) return undefined;
	const file = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort().at(-1);
	return file ? join(dir, file) : undefined;
}

function duration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}

function clock(iso: string | undefined): string {
	return iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "--:--";
}

/** The plan row a task text implements: a `### Task N — …` heading, or `Task N` alone. */
function taskRow(task: string | undefined): number | undefined {
	const match = /^(?:#{2,4}\s+)?Task\s+(\d+)\b/.exec((task ?? "").trim());
	return match ? Number.parseInt(match[1], 10) : undefined;
}

function pathOf(args: Record<string, unknown>): string {
	const p = args.path ?? args.file_path ?? "";
	return typeof p === "string" ? p : "";
}

function commandOf(args: Record<string, unknown>): string {
	return typeof args.command === "string" ? args.command : "";
}

function textOf(message: Message): string {
	return (message.content ?? [])
		.map((c) => (c.type === "text" ? (c as { text?: string }).text ?? "" : ""))
		.join(" ");
}

/** The plan on disk: its status, its rows and their agents as marked now. */
function planState(file: string, projectDir: string): { status: string; rows: string[][] } | undefined {
	const full = file.startsWith("/") ? file : join(projectDir, file);
	if (!existsSync(full)) return undefined;
	const text = readFileSync(full, "utf8");
	const status = /^status:\s*(\w+)/m.exec(text)?.[1] ?? "?";
	const rows = text
		.split("\n")
		.filter((line) => /^\|\s*\d+\s*\|/.test(line))
		.map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
	return { status, rows };
}

function report(file: string, projectDir: string): string {
	const entries = load(file);
	const out: string[] = [];
	const at = entries.map((e) => (e.timestamp ? Date.parse(e.timestamp) : NaN)).filter((t) => !Number.isNaN(t));
	const messages = entries.filter((e) => e.type === "message" && e.message);
	const assistant = messages.filter((e) => e.message!.role === "assistant");
	const results = messages.filter((e) => e.message!.role === "toolResult");
	const calls: ToolCall[] = assistant.flatMap((e) =>
		(e.message!.content ?? []).filter((c): c is Extract<Content, { type: "toolCall" }> => c.type === "toolCall").map((c) => ({ id: c.id, name: c.name, arguments: c.arguments ?? {}, at: e.timestamp })),
	);
	const resultOf = (id: string): Message | undefined => results.find((e) => e.message!.toolCallId === id)?.message;
	const byName = (name: string): ToolCall[] => calls.filter((c) => c.name === name);
	const compactions = entries.filter((e) => e.type === "compaction").length;
	const nudges = entries.filter((e) => e.type === "custom" && e.customType === "plan-flow.nudge").length;

	out.push(`session   ${file.split("/").at(-1)} · ${clock(entries[0]?.timestamp)} → ${clock(entries.at(-1)?.timestamp)} · ${duration((at.at(-1) ?? 0) - (at[0] ?? 0))} · ${entries.length} entries · compactions ${compactions}`);

	// The grill ends at the first write of a plan file.
	const planWrite = calls.findIndex((c) => (c.name === "write" || c.name === "edit") && pathOf(c.arguments).includes(PLAN_DIR));
	const grillEnd = planWrite < 0 ? calls.length : planWrite;
	const planFile = planWrite < 0 ? undefined : pathOf(calls[planWrite].arguments);

	// The grill.
	const asks = calls.filter((c, i) => i < grillEnd && c.name === "ask_user_question");
	const questions = asks.map((c) => ((c.arguments.questions as unknown[]) ?? []).length);
	const askResults = asks.map((c) => resultOf(c.id)).filter((r): r is Message => !!r);
	const userMs = askResults.reduce((sum, r) => sum + (r.durationMs ?? 0), 0);
	const abandoned = askResults.filter((r) => /abandon/i.test(textOf(r))).length;
	out.push(`grill     ${asks.length} rounds · ${questions.reduce((a, b) => a + b, 0)} questions (${questions.join("/") || "—"}) · your time in forms ${duration(userMs)}${abandoned ? ` · abandoned ${abandoned}` : ""}`);

	const usageOf = (children: Child[]): { n: number; failed: number; cost: number; input: number; output: number; cacheRead: number; turns: number; calls: number; ms: number } => {
		const u = { n: children.length, failed: 0, cost: 0, input: 0, output: 0, cacheRead: 0, turns: 0, calls: 0, ms: 0 };
		for (const c of children) {
			if (c.status === "failed" || c.status === "aborted") u.failed++;
			u.cost += c.usage?.cost ?? 0;
			u.input += c.usage?.input ?? 0;
			u.output += c.usage?.output ?? 0;
			u.cacheRead += c.usage?.cacheRead ?? 0;
			u.turns += c.usage?.turns ?? 0;
			u.calls += c.calls?.length ?? 0;
		}
		return u;
	};
	const k = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`);
	const usageText = (u: ReturnType<typeof usageOf>): string =>
		`$${u.cost.toFixed(2)} · in ${k(u.input)} / out ${k(u.output)} / cache read ${k(u.cacheRead)} · ${u.calls} calls`;

	// Every subagent call with its children, split into facts (before the plan) and the run (after).
	const subagentCalls = byName("subagent").map((c) => {
		const index = calls.indexOf(c);
		const tasks = (c.arguments.tasks as Array<{ agent?: string; task?: string; spec?: string }> | undefined) ?? [];
		const items = tasks.length ? tasks : [{ agent: c.arguments.agent as string | undefined, task: c.arguments.task as string | undefined, spec: c.arguments.spec as string | undefined }];
		return { call: c, index, mode: tasks.length ? "tasks" : "single", items, details: resultOf(c.id)?.details, at: c.at };
	});
	const facts = subagentCalls.filter((s) => s.index < grillEnd);
	const run = subagentCalls.filter((s) => s.index >= grillEnd);
	if (facts.length) {
		const children = facts.flatMap((s) => s.details?.results ?? []);
		const u = usageOf(children);
		const maxParallel = Math.max(...facts.map((s) => s.items.length));
		const agents = [...new Set(children.map((c) => c.agent ?? "?"))].join(", ");
		out.push(`          facts: ${facts.length} calls · ${u.n} ${agents} children · ${maxParallel} at most at once · ${usageText(u)}`);
	}

	// The plan: on disk as it is now, and in the transcript as it was touched.
	const planEdits = calls.filter((c, i) => i > planWrite && (c.name === "write" || c.name === "edit") && pathOf(c.arguments).includes(PLAN_DIR));
	if (planFile) {
		const state = planState(planFile, projectDir);
		const rows = state?.rows ?? [];
		const agents = rows.map((r) => r[3] ?? "?");
		const count = (re: RegExp): number => agents.filter((a) => re.test(a)).length;
		out.push(
			`plan      ${planFile.replace(projectDir + "/", "")} · ${state?.status ?? "not on disk"} · ${rows.length} rows · marked done ${count(/done/)} / self ${count(/self/)} / open ${rows.length - count(/done|self/)} · written ${clock(calls[planWrite]?.at)} · edited ${planEdits.length}× since (marks and fixes)`,
		);
	} else out.push("plan      none written");

	// The run.
	if (run.length) {
		const tasksCalls = run.filter((s) => s.mode === "tasks");
		const children = run.flatMap((s) => s.details?.results ?? []);
		const u = usageOf(children);
		// Rows are dispatched by the agents that implement; a `reviewer` child is a pass over a landed row, not a second dispatch.
		const reviewers = children.filter((c) => c.agent === "reviewer");
		const rows = children.filter((c) => c.agent !== "reviewer").map((c) => taskRow(c.task)).filter((r): r is number => r !== undefined);
		const dispatched = [...new Set(rows)].sort((a, b) => a - b);
		const again = [...new Set(rows.filter((r, i) => rows.indexOf(r) !== i))].sort((a, b) => a - b);
		const reviewed = [...new Set(reviewers.map((c) => taskRow(c.task)).filter((r): r is number => r !== undefined))].sort((a, b) => a - b);
		const reviewUsage = usageOf(reviewers);
		const maxParallel = Math.max(...run.map((s) => s.items.length));
		const planRows = (planState(planFile ?? "", projectDir)?.rows ?? []).length;
		const skipped = planRows ? Array.from({ length: planRows }, (_, i) => i + 1).filter((r) => !dispatched.includes(r)) : [];
		out.push(
			`run       subagent calls ${run.length}: tasks ${tasksCalls.length} (${tasksCalls.map((s) => s.items.length).join("/") || "—"}) · single ${run.length - tasksCalls.length} · ${maxParallel} at most at once`,
		);
		out.push(`          rows dispatched: ${dispatched.join(" ") || "—"}${again.length ? ` · fix-ups: ${again.join(", ")}` : ""}${skipped.length ? ` · never dispatched: ${skipped.join(" ")}` : ""}`);
		if (reviewed.length) out.push(`          reviewed by reviewer: ${reviewed.join(" ")}${reviewUsage.failed ? ` · ${reviewUsage.failed} failed` : ""} · $${reviewUsage.cost.toFixed(2)} · ${reviewUsage.calls} calls`);
		const byAgent = new Map<string, number>();
		for (const c of children) byAgent.set(c.agent ?? "?", (byAgent.get(c.agent ?? "?") ?? 0) + 1);
		out.push(`          children ${u.n} (${[...byAgent].map(([a, n]) => `${a} ${n}`).join(", ")}) · failed ${u.failed} · ${usageText(u)}`);

		// The review by hand: what the main agent did between the plan and the end, itself.
		const after = calls.filter((_, i) => i > planWrite);
		const diffs = after.filter((c) => c.name === "bash" && /git diff/.test(commandOf(c.arguments))).length;
		const reads = after.filter((c) => c.name === "read").length;
		const checks = after.filter((c) => c.name === "bash" && /npm (test|run check)/.test(commandOf(c.arguments))).length;
		const perRow = dispatched.length ? ((diffs + reads + checks) / dispatched.length).toFixed(1) : "—";
		out.push(`          review by hand: git diff ${diffs} · reads ${reads} · checks ${checks} · ${perRow} actions per row`);
		const hand = after.filter((c) => (c.name === "edit" || c.name === "write") && !pathOf(c.arguments).includes(PLAN_DIR));
		if (hand.length) out.push(`          hand edits by the main agent: ${hand.length} (${[...new Set(hand.map((c) => pathOf(c.arguments)))].join(", ")})`);
	}

	// Turns: how each one ended — in a nudge from plan-flow, in a prompt from the user, or at the end.
	const textOnly = assistant.filter((e) => !(e.message!.content ?? []).some((c) => c.type === "toolCall"));
	const howEnded = (e: Entry): "nudged" | "prompted" | "end" => {
		const next = entries[entries.indexOf(e) + 1];
		if (!next) return "end";
		return next.type === "custom" || next.type === "custom_message" ? "nudged" : "prompted";
	};
	const nudged = textOnly.filter((e) => howEnded(e) === "nudged").length;
	const errors = results.filter((e) => e.message!.isError);
	out.push(
		`turns     ${textOnly.length} ended in text (nudged ${nudged} · you prompted ${textOnly.filter((e) => howEnded(e) === "prompted").length}) · nudges ${nudges} · tool errors ${errors.length}${errors.length ? ` (${[...new Set(errors.map((e) => e.message!.toolName))].join(", ")})` : ""}`,
	);
	return out.join("\n");
}

const [arg] = process.argv.slice(2);
const projectDir = process.cwd();
const file = arg === "--latest" ? latest(projectDir) : arg;
if (!file || !existsSync(file)) {
	console.error("usage: node scripts/scoreboard.ts <session.jsonl> | --latest");
	process.exit(1);
}
console.log(report(file, projectDir));
