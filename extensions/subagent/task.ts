/** What a tool call targets, on one line: its command, pattern, query or file, for the live view. */
export function summarizeCall(name: string, args: Record<string, unknown> | undefined): string {
	const a = args ?? {};
	const first = (value: unknown): string => (typeof value === "string" ? value.trim().split("\n")[0] : "");
	const target =
		first(a.command) ||
		first(a.pattern) ||
		first(a.query) ||
		first(a.url) ||
		first(a.path) ||
		first(a.file_path) ||
		first(a.subject) ||
		first(a.description) ||
		"";
	const shown = target.length > 60 ? `${target.slice(0, 59)}…` : target;
	return shown ? `${name} ${shown}` : name;
}

/** The plan row a task implements, from a `### Task N — …` heading in its text. */
export function taskRowOf(task: string): number | undefined {
	const match = /^#{2,4}\s+Task\s+(\d+)\b/.exec(task.trim());
	return match ? Number.parseInt(match[1], 10) : undefined;
}

/** A task's title: its heading, or its first line. */
export function taskTitle(task: string): string {
	return task.trim().split(/\r?\n/, 1)[0].replace(/^#+\s*/, "").trim();
}
