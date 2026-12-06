/**
 * repair — fixes the argument slips GLM makes regularly, in the assistant
 * message before pi validates the calls, so the model does not spend a round
 * trip on a predictable error. Three days of sessions, GLM-5.4 only: `todo`
 * without `action` (5 of 158 calls), `ask_user_question` option labels over 60
 * characters (4 of 42), `edit` with `newContent` instead of `oldText`/`newText`
 * (1 of 236). The first two are repaired; the third cannot be — the old text is
 * unknown — so pi's error gets a hint appended instead. Every repair is
 * announced in the TUI, never silent.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, TextContent, ToolCall } from "@earendil-works/pi-ai";

/** The rpiv tools' hard limits: option label and question header. */
export const MAX_LABEL_LENGTH = 60;
export const MAX_HEADER_LENGTH = 16;
const RECOMMENDED = " (Recommended)";

type Args = Record<string, unknown>;
type Note = string;
type Fix = { args: Args; notes: Note[] };

function isRecord(value: unknown): value is Args {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `todo` without `action`: a batch or a subject means `create`, an id means
 * `update`. Anything else is left for pi's validation to report.
 */
export function repairTodo(args: unknown): { args: Args; notes: Note[] } | undefined {
	if (!isRecord(args) || args.action !== undefined) return undefined;
	if (Array.isArray(args.tasks) || typeof args.subject === "string") return { args: { ...args, action: "create" }, notes: ["todo.action ← create"] };
	if (args.id !== undefined) return { args: { ...args, action: "update" }, notes: ["todo.action ← update"] };
	return undefined;
}

/** A label cut to `max` characters at a word boundary, an ellipsis marking the cut; a trailing " (Recommended)" survives. */
export function fitLabel(label: string, max = MAX_LABEL_LENGTH): string {
	if (label.length <= max) return label;
	const keep = label.endsWith(RECOMMENDED) ? RECOMMENDED : "";
	const stem = label.slice(0, label.length - keep.length);
	const budget = max - keep.length - 1;
	const cut = stem.lastIndexOf(" ", budget);
	const head = (cut >= max / 2 ? stem.slice(0, cut) : stem.slice(0, budget)).trimEnd();
	return `${head}…${keep}`;
}

/** A question header (a chip next to the question) cut to its limit the same way. */
export function fitHeader(header: string, max = MAX_HEADER_LENGTH): string {
	return fitLabel(header, max);
}

/** `ask_user_question`: long labels and headers are fitted to their limits. Returns what changed. */
export function repairQuestionnaire(args: unknown): Fix | undefined {
	if (!isRecord(args) || !Array.isArray(args.questions)) return undefined;
	const notes: Note[] = [];
	const questions = args.questions.map((question: unknown, q: number) => {
		if (!isRecord(question)) return question;
		const patched: Args = { ...question };
		if (typeof question.header === "string" && question.header.length > MAX_HEADER_LENGTH) {
			patched.header = fitHeader(question.header);
			notes.push(`questions.${q}.header ${question.header.length}→${MAX_HEADER_LENGTH}`);
		}
		if (Array.isArray(question.options)) {
			patched.options = question.options.map((option: unknown, o: number) => {
				if (!isRecord(option) || typeof option.label !== "string" || option.label.length <= MAX_LABEL_LENGTH) return option;
				notes.push(`questions.${q}.options.${o}.label ${option.label.length}→${MAX_LABEL_LENGTH}`);
				return { ...option, label: fitLabel(option.label) };
			});
		}
		return patched;
	});
	return notes.length === 0 ? undefined : { args: { ...args, questions }, notes };
}

/** The repairs for one tool call; undefined when nothing changes. */
export function repairToolCall(name: string, args: unknown): Fix | undefined {
	if (name === "todo") return repairTodo(args);
	if (name === "ask_user_question") return repairQuestionnaire(args);
	return undefined;
}

/** All tool calls of an assistant message's content, repaired; undefined when nothing changes. */
export function repairContent(content: AssistantMessage["content"]): { content: AssistantMessage["content"]; notes: Note[] } | undefined {
	if (!Array.isArray(content)) return undefined;
	const notes: Note[] = [];
	const repaired = content.map((item): AssistantMessage["content"][number] => {
		if (item.type !== "toolCall") return item;
		const fix = repairToolCall(item.name, item.arguments);
		if (!fix) return item;
		notes.push(...fix.notes);
		return { ...item, arguments: fix.args as ToolCall["arguments"] };
	});
	return notes.length === 0 ? undefined : { content: repaired, notes };
}

/**
 * The hint appended to pi's `edit` validation error when the model invented a
 * whole-content key. pi skips the `tool_result` hook for a failed validation, so
 * this runs on the error's own message; the error echoes the arguments it
 * received, which is where the invented key shows.
 */
export function editHint(errorText: string): string | undefined {
	if (!/oldText: missing|newText: missing/.test(errorText) || !/"(newContent|oldContent|content)"\s*:/.test(errorText)) return undefined;
	return "Hint (pi-kit): `edit` takes `edits: [{ path, oldText, newText }]` — exact text to replace and its replacement. To replace a whole file, call `write` with `content`.";
}

export default function repair(pi: ExtensionAPI): void {
	pi.on("message_end", (event, ctx) => {
		if (event.message.role === "assistant") {
			const fix = repairContent(event.message.content);
			if (!fix) return undefined;
			if (ctx.hasUI) ctx.ui.notify(`repair: ${fix.notes.join(", ")}`, "info");
			return { message: { ...event.message, content: fix.content } };
		}
		if (event.message.role !== "toolResult" || event.message.toolName !== "edit" || !event.message.isError) return undefined;
		const errorText = event.message.content.filter((item): item is TextContent => item.type === "text").map((item) => item.text).join("\n");
		const hint = editHint(errorText);
		return hint ? { message: { ...event.message, content: [...event.message.content, { type: "text", text: hint }] } } : undefined;
	});
}
