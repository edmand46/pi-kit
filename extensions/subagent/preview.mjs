#!/usr/bin/env node
// The live digest of a subagent child, printed on its Herdr terminal: the
// child's JSON event stream (pi --mode json) as readable lines, so a peek at
// the terminal shows what the agent is doing while the parent reads the same
// stream from the file `tee` writes. Plain Node, no dependencies, ANSI when
// stdout is a terminal.
//
//   pi --mode json -p … | tee events.jsonl | node preview.mjs
//
//   task  Task 3 — Rewrite the status line
//   ● edit extensions/bottom/render.ts
//   ✓ edit extensions/bottom/render.ts · 240ms
//   The status line now reads …                     (assistant text, as it streams)
//   ✗ bash npm test · 1.2s · exit 1
//   ── done · 7 calls · 1m 20s ──

const tty = process.stdout.isTTY;
const c = {
	dim: (s) => (tty ? `\x1b[2m${s}\x1b[0m` : s),
	yellow: (s) => (tty ? `\x1b[33m${s}\x1b[0m` : s),
	green: (s) => (tty ? `\x1b[32m${s}\x1b[0m` : s),
	red: (s) => (tty ? `\x1b[31m${s}\x1b[0m` : s),
	cyan: (s) => (tty ? `\x1b[36m${s}\x1b[0m` : s),
};

const started = Date.now();
const starts = new Map(); // toolCallId → { summary, at }: the end event carries no arguments
let calls = 0;
let inText = false; // an assistant text block is streaming: deltas go out without a newline
let taskShown = false;

const firstLine = (value) => (typeof value === "string" ? value.trim().split("\n")[0] : "");
const short = (value, max = 70) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function summarize(name, args) {
	const a = args && typeof args === "object" ? args : {};
	// What a call targets: its command, pattern, query or URL first, then the file it names.
	const target = firstLine(a.command) || firstLine(a.pattern) || firstLine(a.query) || firstLine(a.url) || firstLine(a.path) || firstLine(a.file_path) || firstLine(a.subject) || firstLine(a.description) || "";
	return target ? `${name} ${short(target)}` : name;
}

function elapsed(from) {
	const ms = Date.now() - from;
	return ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function endText() {
	if (inText) {
		process.stdout.write("\n");
		inText = false;
	}
}

function line(text) {
	endText();
	process.stdout.write(`${text}\n`);
}

function onEvent(event) {
	switch (event.type) {
		case "message_end": {
			const message = event.message;
			if (message.role === "user" && !taskShown) {
				taskShown = true;
				// The prompt is a string, or text parts as an assistant message carries them.
				const text = typeof message.content === "string" ? message.content : Array.isArray(message.content) ? message.content.filter((part) => part?.type === "text").map((part) => part.text).join("\n") : "";
				const head = text.trim().replace(/^#+\s*/, "").split("\n")[0];
				if (head) line(c.dim(`task  ${short(head, 100)}`));
			}
			if (message.role === "assistant") endText();
			return;
		}
		case "message_update": {
			const delta = event.assistantMessageEvent;
			if (delta.type === "text_delta" && delta.contentIndex === 0) {
				process.stdout.write(delta.delta);
				inText = true;
			}
			return;
		}
		case "tool_execution_start": {
			calls += 1;
			const summary = summarize(event.toolName, event.args);
			starts.set(event.toolCallId, { summary, at: Date.now() });
			line(`${c.yellow("●")} ${summary}`);
			return;
		}
		case "tool_execution_end": {
			const start = starts.get(event.toolCallId);
			starts.delete(event.toolCallId);
			const startedAt = start?.at ?? Date.now();
			const summary = start?.summary ?? event.toolName;
			const time = elapsed(startedAt);
			if (event.isError) {
				const text = (event.result?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
				const reason = short(firstLine(text) || "error", 80);
				line(`${c.red("✗")} ${summary} ${c.dim(`· ${time} · ${reason}`)}`);
			} else {
				line(`${c.green("✓")} ${summary} ${c.dim(`· ${time}`)}`);
			}
			return;
		}
		case "auto_retry_start":
			line(c.cyan(`↻ retry ${event.attempt}/${event.maxAttempts} ${c.dim(`· ${short(event.errorMessage ?? "", 80)}`)}`));
			return;
		case "compaction_start":
			line(c.cyan(`∑ compaction ${c.dim(`(${event.reason})`)}`));
			return;
		case "agent_end":
			line(c.dim(`── turn done · ${calls} calls · ${elapsed(started)} ──`));
			return;
		case "agent_settled":
			if (event.aborted) line(c.red(`── aborted · ${calls} calls · ${elapsed(started)} ──`));
			else line(c.dim(`── done · ${calls} calls · ${elapsed(started)} ──`));
			return;
		default:
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	const lines = chunk.split("\n");
	lines[0] = buffer + lines[0];
	buffer = lines.pop() ?? "";
	for (const l of lines) {
		const trimmed = l.trim();
		if (!trimmed) continue;
		let event;
		try {
			event = JSON.parse(trimmed);
		} catch {
			continue;
		}
		try {
			onEvent(event);
		} catch {
			// a digest never breaks the child
		}
	}
});
process.stdin.on("end", () => {
	endText();
	process.stdout.write("");
});
