/**
 * /context — read-only breakdown of what fills the context window.
 *
 * Sources: ctx.getContextUsage() (total), ctx.getSystemPrompt(), active tool
 * schemas, and ctx.sessionManager.buildSessionProjection() (messages after
 * compaction and context edits). Nothing here mutates the session.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	DEFAULT_COMPACTION_SETTINGS,
	type ExtensionAPI,
	type ExtensionCommandContext,
	estimateTokens,
} from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** Minimal styling surface: Pi's theme, or identity for non-TUI output. */
export interface Pen {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

const plainPen: Pen = { fg: (_c, t) => t, bold: (t) => t };

export interface ReportTool {
	name: string;
	description?: string;
	parameters?: unknown;
}

export interface ReportInput {
	model: string;
	/** Working directory, used to shorten paths in block labels. */
	cwd: string;
	windowTokens: number;
	/** ctx.getContextUsage().tokens — provider-reported, null when unknown. */
	usedTokens: number | null;
	systemPrompt: string;
	activeTools: ReportTool[];
	messages: AgentMessage[];
	/** Tokens at which auto-compaction triggers, if enabled. */
	compactAt?: number | null;
}

const tok = (text: string) => Math.ceil(text.length / 4);

const fmt = (n: number) =>
	n >= 1_000_000
		? `${+(n / 1_000_000).toFixed(1)}M`
		: n >= 10_000
			? `${Math.round(n / 1000)}k`
			: n >= 1000
				? `${(n / 1000).toFixed(1)}k`
				: `${n}`;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const oneLine = (text: string, max = 48) => clip(text.replace(/\s+/g, " ").trim(), max);

/** First string argument of a tool call — enough to name it (command, path, query). */
const firstString = (args: unknown): string => {
	if (!args || typeof args !== "object") return "";
	if ("command" in args && typeof (args as { command: unknown }).command === "string") {
		return (args as { command: string }).command;
	}
	for (const value of Object.values(args as Record<string, unknown>)) {
		if (typeof value === "string" && value.trim()) return value;
	}
	return "";
};

const clipRight = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Keep the end of a path: the file name is what names the block. */
const clipLeft = (text: string, max: number) => (text.length > max ? `…${text.slice(text.length - max + 1)}` : text);

const PATH_TOOLS = new Set(["read", "write", "edit", "multiedit", "grep", "find", "ls", "glob"]);

const shortenPath = (value: string, cwd: string, max: number) => {
	let path = value;
	if (cwd && path.startsWith(`${cwd}/`)) path = path.slice(cwd.length + 1);
	else if (path.startsWith(`${homedir()}/`)) path = `~/${path.slice(homedir().length + 1)}`;
	return clipLeft(path, max);
};

const shortToolName = (name: string) => {
	const parts = name.split("__");
	return parts.length >= 3 && parts[0] === "mcp" ? parts.slice(2).join("__") : name;
};

/** Commands often embed absolute paths that would otherwise eat the whole label. */
const shortenInside = (text: string, cwd: string) => {
	let out = text;
	if (cwd) out = out.split(`${cwd}/`).join("");
	return out.split(`${homedir()}/`).join("~/");
};

const blobLabel = (tool: string, args: unknown, cwd: string, max = 56): string => {
	const value = firstString(args);
	if (!value) return "";
	if (PATH_TOOLS.has(tool)) return shortenPath(value, cwd, max);
	// `cd dir && cmd` spends the whole label on the directory.
	const body = tool === "bash" ? value.replace(/^\s*cd\s+\S+\s*&&\s*/i, "") : oneLine(value);
	return clipRight(shortenInside(body.trim(), cwd), max);
};

const contentPreview = (content: unknown): string => {
	if (typeof content === "string") return oneLine(content);
	if (!Array.isArray(content)) return "";
	const text = content.find((b) => b && typeof b === "object" && (b as { type?: string }).type === "text");
	return text ? oneLine((text as { text: string }).text) : "";
};

const imageCount = (content: unknown): number =>
	Array.isArray(content) ? content.filter((b) => b && (b as { type?: string }).type === "image").length : 0;

export function buildReport(input: ReportInput, pen: Pen = plainPen): string[] {
	const { windowTokens, usedTokens, cwd } = input;
	const dim = (text: string) => pen.fg("dim", text);
	const systemTokens = tok(input.systemPrompt);

	const tools = input.activeTools
		.map((tool) => ({
			name: shortToolName(tool.name),
			tokens: tok(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })),
		}))
		.sort((a, b) => b.tokens - a.tokens);
	const toolsTotal = tools.reduce((sum, tool) => sum + tool.tokens, 0);

	const cat = {
		results: { label: "tool results", t: 0, c: 0 },
		thinking: { label: "thinking", t: 0, c: 0 },
		calls: { label: "tool calls", t: 0, c: 0 },
		user: { label: "user", t: 0, c: 0 },
		text: { label: "assistant text", t: 0, c: 0 },
		system: { label: "system patches", t: 0, c: 0 },
	};
	const blobs: { tool: string; target: string; tokens: number }[] = [];
	const callLabels = new Map<string, { tool: string; target: string }>();
	let images = 0;

	for (const [index, message] of input.messages.entries()) {
		switch (message.role) {
			case "system": {
				// The leading system message is the base prompt plus tool declarations,
				// already measured above as the fixed cost.
				if (index === 0) break;
				cat.system.t += estimateTokens(message);
				cat.system.c++;
				break;
			}
			case "user": {
				const t = estimateTokens(message);
				cat.user.t += t;
				cat.user.c++;
				images += imageCount(message.content);
				if (t > 800) blobs.push({ tool: "user", target: contentPreview(message.content) || "message", tokens: t });
				break;
			}
			case "assistant": {
				cat.text.c++;
				for (const block of message.content) {
					if (block.type === "text") cat.text.t += tok(block.text);
					else if (block.type === "thinking") cat.thinking.t += tok(block.thinking ?? "");
					else if (block.type === "toolCall") {
						cat.calls.t += tok(JSON.stringify(block.arguments ?? {}));
						cat.calls.c++;
						callLabels.set(block.id, {
							tool: shortToolName(block.name),
							target: blobLabel(block.name, block.arguments, cwd),
						});
					}
				}
				break;
			}
			case "toolResult": {
				const t = estimateTokens(message);
				cat.results.t += t;
				cat.results.c++;
				images += imageCount(message.content);
				const label = callLabels.get(message.toolCallId);
				blobs.push({
					tool: label?.tool ?? shortToolName(message.toolName),
					// The call can be gone (compaction, context edit): fall back to the output itself.
					target: label?.target || clipRight(contentPreview(message.content), 56),
					tokens: t,
				});
				break;
			}
		}
	}

	const buckets = [cat.results, cat.thinking, cat.calls, cat.user, cat.text, cat.system].filter((bucket) => bucket.t > 0);
	const messagesTotal = buckets.reduce((sum, bucket) => sum + bucket.t, 0);
	const fixedTotal = systemTokens + toolsTotal;
	const estimated = fixedTotal + messagesTotal;
	// 0 means the provider has not reported usage yet (fresh or just-compacted session).
	const reported = usedTokens === null || usedTokens <= 0 ? null : usedTokens;
	const used = reported ?? estimated;
	const pct = windowTokens > 0 ? Math.round((used / windowTokens) * 100) : 0;

	const lines: string[] = [];
	lines.push(
		`${pen.bold("CONTEXT")}  ${pen.fg("accent", fmt(used))} ${dim(`/ ${fmt(windowTokens)}`)}  ${pen.fg(pct >= 80 ? "error" : pct >= 50 ? "warning" : "success", `${pct}%`)}${input.model ? dim(`  ${input.model}`) : ""}`,
	);
	const meta = [
		reported === null ? "usage: no response yet" : `usage: ${fmt(reported)}`,
		`estimate: ${fmt(estimated)}`,
		`${input.messages.length} messages`,
	];
	if (images > 0) meta.push(`${images} images`);
	if (input.compactAt) meta.push(`auto-compact at ${fmt(input.compactAt)}`);
	lines.push(dim(meta.join(" · ")));
	lines.push("");

	const share = (part: number, whole: number) => {
		const pct = whole > 0 ? (part / whole) * 100 : 0;
		return `${pct > 0 && pct < 1 ? "<1" : Math.round(pct)}%`.padStart(4);
	};
	// Bars are scaled to the largest row of their section, so short sections stay readable.
	const bar = (tokens: number, max: number) => {
		const filled = max > 0 ? Math.min(12, Math.round((tokens / max) * 12)) : 0;
		return pen.fg("accent", "█".repeat(filled)) + dim("░".repeat(12 - filled));
	};
	const row = (label: string, tokens: number, max: number, whole: number, count?: number) =>
		`${label.padEnd(22)}${fmt(tokens).padStart(7)}  ${bar(tokens, max)}  ${share(tokens, whole)}${count ? dim(`  ${count}×`) : ""}`;

	lines.push(`${pen.bold("FIXED")}${dim(`  ${fmt(fixedTotal)}`)}`);
	const fixedMax = Math.max(systemTokens, toolsTotal);
	lines.push(row("system prompt", systemTokens, fixedMax, fixedTotal));
	lines.push(row(`tool schemas (${tools.length})`, toolsTotal, fixedMax, fixedTotal));
	lines.push("");

	if (input.messages.length === 0) {
		lines.push(dim("No messages yet — only the fixed cost above is sent."));
	} else {
		// Largest first: the report reads like a Pareto of what to cut.
		lines.push(`${pen.bold("MESSAGES")}${dim(`  ${fmt(messagesTotal)}`)}`);
		const messagesMax = Math.max(...buckets.map((bucket) => bucket.t));
		for (const bucket of [...buckets].sort((a, b) => b.t - a.t)) {
			lines.push(
				row(
					bucket.label,
					bucket.t,
					messagesMax,
					messagesTotal,
					bucket === cat.text ? undefined : bucket.c || undefined,
				),
			);
		}
		lines.push("");

		const top = [...blobs].sort((a, b) => b.tokens - a.tokens).slice(0, 8);
		if (top.length > 0) {
			lines.push(pen.bold("BIGGEST BLOCKS"));
			for (const blob of top) lines.push(`${fmt(blob.tokens).padStart(7)}  ${blob.tool.padEnd(9)}  ${blob.target}`);
			lines.push("");
		}
	}

	if (tools.length > 0) {
		lines.push(`${pen.bold("TOOL SCHEMAS")}${dim(`  ${tools.length} tools · ${fmt(toolsTotal)}`)}`);
		for (const tool of tools.slice(0, 10)) lines.push(`${fmt(tool.tokens).padStart(7)}  ${tool.name}`);
		const rest = tools.slice(10);
		if (rest.length > 0) {
			lines.push(dim(`${fmt(rest.reduce((sum, tool) => sum + tool.tokens, 0)).padStart(7)}  … ${rest.length} more`));
		}
	}

	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

/** Scrollable report screen. Answers to arrows, j/k, space, page keys, q and escape. */
async function showReport(ctx: ExtensionCommandContext, lines: string[]): Promise<void> {
	await ctx.ui.custom<void>(
		(tui, theme, _keybindings, done) => {
			let offset = 0;
			const viewport = () => {
				const rows = tui.terminal.rows;
				return Math.max(5, Math.min(lines.length, Math.floor(rows * 0.85)));
			};

			const hint = () => {
				const height = viewport();
				const position = lines.length > height ? `${offset + 1}-${Math.min(offset + height, lines.length)}/${lines.length}  ` : "";
				return theme.fg("dim", `${position}↑↓ j/k scroll · space page · q close`);
			};

			return {
				render(width: number): string[] {
					const height = viewport();
					offset = Math.max(0, Math.min(offset, lines.length - height));
					const body = lines.slice(offset, offset + height);
					// Overlay rows are composited over old content, so every line must fill the width.
					return [...body, hint()].map((line) => {
						const clipped = truncateToWidth(line, width);
						return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
					});
				},
				handleInput(data: string): void {
					const height = viewport();
					const page = Math.max(1, height - 2);
					const clamp = () => {
						offset = Math.max(0, Math.min(offset, Math.max(0, lines.length - height)));
					};
					if (matchesKey(data, "up") || data === "k") offset--;
					else if (matchesKey(data, "down") || data === "j") offset++;
					else if (matchesKey(data, "pageUp")) offset -= page;
					else if (matchesKey(data, "pageDown") || data === " ") offset += page;
					else if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "enter")) {
						done();
						return;
					} else return;
					clamp();
					tui.requestRender();
				},
				invalidate(): void {},
			};
		},
		{ overlay: true, overlayOptions: { width: "100%", maxHeight: "90%", margin: 0 } },
	);
}

export function __selfCheck(): void {
	const assert = (condition: boolean, message: string) => {
		if (!condition) throw new Error(`self-check failed: ${message}`);
	};
	const user = (text: string) => ({ role: "user", content: text, timestamp: 0 }) as unknown as AgentMessage;
	const call = (id: string, name: string, args: unknown) => ({ id, name, arguments: args, type: "toolCall" });
	const assistant = (content: unknown[]) =>
		({ role: "assistant", content, usage: {}, timestamp: 0 }) as unknown as AgentMessage;
	const result = (toolCallId: string, toolName: string, text: string) =>
		({
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 0,
		}) as unknown as AgentMessage;

	const cwd = "/home/me/project";
	// Sized so every row prints as a plain integer and can be parsed back.
	const base = {
		model: "test",
		cwd,
		windowTokens: 1000,
		systemPrompt: "x".repeat(400),
		activeTools: [
			{ name: "bash", description: "run shell", parameters: { type: "object", properties: { command: { type: "string" } } } },
			{ name: "read", parameters: {} },
		],
		messages: [
			user("hello"),
			assistant([
				call("c1", "bash", { command: "cd /some/very/long/directory && npm test -- --watch=false --reporter=verbose" }),
				call("c2", "read", { path: `${cwd}/src/deep/nested/component/main-file.tsx` }),
				{ type: "thinking", thinking: "t".repeat(400) },
				{ type: "text", text: "d".repeat(40) },
			]),
			result("c1", "bash", "y".repeat(2000)),
			result("c2", "read", "z".repeat(1200)),
		],
	};

	const joined = buildReport({ ...base, usedTokens: 500 }).join("\n");
	assert(/CONTEXT\s+500\s+\/\s+1\.0k\s+50%/.test(joined), "header uses reported usage");

	// Categories: tool results 500 + 300, thinking 100, tool calls 6, user 2, assistant text 10.
	const rowValue = (label: string) =>
		Number(joined.match(new RegExp(`${label}\\s+(\\d+)\\s+[█░]+\\s+(?:<\\d+|\\d+)%`))?.[1]);
	assert(rowValue("tool results") === 800, `tool results row, got ${rowValue("tool results")}`);
	assert(rowValue("thinking") === 100, `thinking row, got ${rowValue("thinking")}`);
	assert(rowValue("assistant text") === 10, "assistant text row");
	const messagesTotal = Number(joined.match(/MESSAGES\s+(\d+)/)?.[1]);
	assert(
		messagesTotal ===
			rowValue("tool results") + rowValue("thinking") + rowValue("tool calls") + rowValue("user") + rowValue("assistant text"),
		`message categories sum to the MESSAGES header, got ${messagesTotal}`,
	);

	// Labels: paths lose the cwd prefix and keep their tail, `cd … &&` is stripped.
	assert(joined.includes("src/deep/nested/component/main-file.tsx"), "path shortened against cwd");
	assert(joined.includes("npm test -- --watch=false"), "bash label drops the leading cd");
	assert(
		buildReport({
			...base,
			usedTokens: 500,
			messages: [
				assistant([call("c3", "bash", { command: `wc -l ${cwd}/src/a.ts` })]),
				result("c3", "bash", "w".repeat(400)),
			],
		})
			.join("\n")
			.includes("wc -l src/a.ts"),
		"cwd prefix is stripped inside a bash command",
	);
	assert(joined.indexOf("bash") < joined.indexOf("read"), "blobs sorted by size");

	const toolSchemas = Number(joined.match(/tool schemas \(\d+\)\s+(\d+)\s/)?.[1]);
	const estimate = fmt(rowValue("system prompt") + toolSchemas + messagesTotal);
	assert(joined.includes(`estimate: ${estimate}`), `estimate equals fixed cost plus messages, want ${estimate}`);

	// No provider usage yet: the estimate drives the header.
	const pending = buildReport({ ...base, usedTokens: 0 }).join("\n");
	assert(pending.includes("usage: no response yet"), "zero usage reads as no response yet");
	assert(pending.includes(`CONTEXT  ${estimate}`), "header falls back to the estimate");

	const empty = buildReport({ ...base, messages: [] }).join("\n");
	assert(empty.includes("No messages yet"), "empty context");
	assert(empty.includes("system prompt"), "fixed cost shown without messages");

	const noWidth = buildReport({ ...base, windowTokens: 0, usedTokens: 0 }).join("\n");
	assert(noWidth.includes("CONTEXT"), "zero window does not divide by zero");

	const longPath = buildReport({
		...base,
		usedTokens: 500,
		messages: [
			assistant([call("c9", "read", { path: `/opt/homebrew/lib/node_modules/${"x".repeat(80)}/docs/readme.md` })]),
			result("c9", "read", "q".repeat(400)),
		],
	}).join("\n");
	assert(longPath.includes("…"), "over-long paths are clipped from the left");
	assert(longPath.includes("docs/readme.md"), "clip keeps the file name");
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("context", {
		description: "Show what fills the context window (read-only)",
		handler: async (_args, ctx) => {
			const usage = ctx.getContextUsage();
			const settings = pi.getSettings() as { compaction?: { enabled?: boolean; reserveTokens?: number } };
			const compaction = settings.compaction;

			const active = new Set(pi.getActiveTools());
			const lines = buildReport(
				{
					model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "",
					cwd: ctx.cwd,
					windowTokens: usage?.contextWindow ?? ctx.model?.contextWindow ?? 0,
					usedTokens: usage?.tokens ?? null,
					systemPrompt: ctx.getSystemPrompt(),
					activeTools: pi.getAllTools().filter((tool) => active.has(tool.name)),
					messages: ctx.sessionManager.buildSessionProjection().messages,
					compactAt:
						compaction?.enabled === false || !usage?.contextWindow
							? null
							: usage.contextWindow - (compaction?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens),
				},
				ctx.hasUI ? (ctx.ui.theme as unknown as Pen) : plainPen,
			);

			if (ctx.mode !== "tui") {
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			await showReport(ctx, lines);
		},
	});
}
