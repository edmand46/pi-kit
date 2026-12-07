import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { generateDiffString, isToolCallEventType, type ExtensionAPI, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const MAX_EXPANDED_LINES = 200;
/** Diff lines shown under an edit or write row before expand; the rest stays behind the expand. */
const COLLAPSED_DIFF_LINES = 10;
/** Nested calls whose status the row shows while a codemode script runs. */
const LIVE_CALL_COUNT = 6;
/** Content snapshots of files about to be overwritten, kept per tool call until the write row reads one. */
const MAX_SNAPSHOTS = 50;

const STYLED_TOOLS = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "codemode"]);

type Theme = {
  fg(token: string, text: string): string;
  bold(text: string): string;
  inverse?(text: string): string;
};

type ContentBlock = { type: string; text?: string };

/** One nested tool call of a codemode script, as pi reports it in the result details. */
type CodemodeCall = {
  name: string;
  args?: string;
  status: "running" | "ok" | "error" | "cancelled";
  durationMs?: number;
  cost?: number;
  error?: string;
};

type Result = {
  content?: ContentBlock[];
  details?: Record<string, unknown>;
};

type View = {
  name: string;
  args: Record<string, unknown>;
  cwd: string;
  theme: Theme;
  outputPad: number;
  expanded: boolean;
  isPartial: boolean;
  isError: boolean;
  durationMs: number | undefined;
  result: Result | undefined;
  /** Content of the file before `write` replaced it: null for a new file, undefined when unknown. */
  previous: string | null | undefined;
  /** When execution started, for the elapsed time while a script runs. */
  startedAt: number | undefined;
};

type Row = {
  label: string;
  target: string;
  facts: string[];
  failed: boolean;
  handledError: boolean;
  detail: string;
  items?: string[];
  /** Plain output, shown expanded in the output color. */
  output: string[];
  /** Already-styled lines: a diff, or a script and its nested calls. Shown capped until expanded. */
  body?: string[];
};

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function shortPath(path: string, cwd: string): string {
  if (!path) return "";
  const absolute = isAbsolute(path) ? path : resolve(cwd, path);
  const relativePath = relative(cwd, absolute);
  return relativePath && !relativePath.startsWith("..") ? relativePath : absolute;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function countLines(text: string): number {
  const trimmed = text.replace(/\s+$/, "");
  return trimmed ? trimmed.split("\n").length : 0;
}

function seconds(durationMs: number | undefined): string[] {
  if (durationMs === undefined) return [];
  const value = durationMs < 10000 ? (durationMs / 1000).toFixed(1) : Math.round(durationMs / 1000).toString();
  return [`${value}s`];
}

function milliseconds(durationMs: number): string {
  return durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1)}s`;
}

function fitLeft(text: string, budget: number): string {
  if (budget <= 0) return "";
  const width = visibleWidth(text);
  if (width <= budget) return text;
  if (budget === 1) return "…";
  return "…" + sliceByColumn(text, width - budget + 1, budget - 1, true);
}

function packItems(items: string[], budget: number): string {
  let packed = "";
  for (let index = 0; index < items.length; index++) {
    const rest = items.length - index - 1;
    const candidate = packed ? `${packed}, ${items[index]}` : items[index];
    const tail = rest > 0 ? `, +${rest} more` : "";
    if (visibleWidth(candidate) + visibleWidth(tail) > budget) {
      if (!packed) return truncateToWidth(candidate, budget, "…");
      return `${packed}, +${rest + 1} more`;
    }
    packed = candidate;
  }
  return packed;
}

function resultText(result: Result | undefined): string {
  if (!result?.content) return "";
  return result.content
    .filter((block) => block.type === "text" && block.text)
    .map((block) => block.text as string)
    .join("\n");
}

function payload(text: string): string {
  return text.split(/\n\n\[/)[0];
}

function truncatedBy(details: unknown): { outputLines?: number; totalLines?: number; truncated?: boolean } | undefined {
  if (!details || typeof details !== "object") return undefined;
  const truncation = (details as Record<string, unknown>).truncation;
  return truncation && typeof truncation === "object" ? (truncation as { outputLines?: number; totalLines?: number; truncated?: boolean }) : undefined;
}

function cappedBy(details: unknown): boolean {
  if (!details || typeof details !== "object") return false;
  const record = details as Record<string, unknown>;
  return record.matchLimitReached !== undefined || record.resultLimitReached !== undefined || record.entryLimitReached !== undefined || truncatedBy(details)?.truncated === true;
}

function outputLines(text: string): string[] {
  const lines = text.replace(/\r/g, "").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function firstLine(text: string): string {
  return outputLines(text)[0] ?? "";
}

/** Added and removed lines of a display diff (`+12 text`, `-3 text`). */
function countDiff(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

const DIFF_LINE = /^([+-\s])(\s*\d*)\s(.*)$/;
type DiffLine = { prefix: string; lineNum: string; content: string };

/**
 * A display diff (` 10 text`, `-3 text`, `+3 text`) as colored lines in the row's own
 * theme: context dim, removed red, added green, and the changed words of a
 * one-line edit inverted — the look of pi's built-in edit renderer.
 */
function diffBody(diff: string, theme: Theme): string[] {
  if (!diff) return [];
  const raw = diff.split("\n");
  const parsed = raw.map((line) => {
    const match = DIFF_LINE.exec(line);
    return match ? { prefix: match[1], lineNum: match[2], content: match[3] } : undefined;
  });
  const out: string[] = [];
  let i = 0;
  while (i < parsed.length) {
    const line = parsed[i];
    if (!line) {
      out.push(theme.fg("toolDiffContext", raw[i]));
      i++;
      continue;
    }
    if (line.prefix !== "-") {
      out.push(line.prefix === "+" ? theme.fg("toolDiffAdded", `+${line.lineNum} ${line.content}`) : theme.fg("toolDiffContext", ` ${line.lineNum} ${line.content}`));
      i++;
      continue;
    }
    const removed: DiffLine[] = [];
    for (let current = parsed[i]; current && current.prefix === "-"; current = parsed[i]) {
      removed.push(current);
      i++;
    }
    const added: DiffLine[] = [];
    for (let current = parsed[i]; current && current.prefix === "+"; current = parsed[i]) {
      added.push(current);
      i++;
    }
    if (removed.length === 1 && added.length === 1) {
      const { removedLine, addedLine } = intraLine(removed[0].content, added[0].content, theme);
      out.push(theme.fg("toolDiffRemoved", `-${removed[0].lineNum} ${removedLine}`));
      out.push(theme.fg("toolDiffAdded", `+${added[0].lineNum} ${addedLine}`));
    } else {
      for (const item of removed) out.push(theme.fg("toolDiffRemoved", `-${item.lineNum} ${item.content}`));
      for (const item of added) out.push(theme.fg("toolDiffAdded", `+${item.lineNum} ${item.content}`));
    }
  }
  return out;
}

/** Two versions of one line: the common start and end plain, the changed middle inverted. */
function intraLine(removed: string, added: string, theme: Theme): { removedLine: string; addedLine: string } {
  const inverse = (text: string): string => (theme.inverse ? theme.inverse(text) : text);
  let start = 0;
  while (start < removed.length && start < added.length && removed[start] === added[start]) start++;
  let endRemoved = removed.length;
  let endAdded = added.length;
  while (endRemoved > start && endAdded > start && removed[endRemoved - 1] === added[endAdded - 1]) {
    endRemoved--;
    endAdded--;
  }
  return {
    removedLine: `${removed.slice(0, start)}${inverse(removed.slice(start, endRemoved))}${removed.slice(endRemoved)}`,
    addedLine: `${added.slice(0, start)}${inverse(added.slice(start, endAdded))}${added.slice(endAdded)}`,
  };
}

function readRow(view: View): Row {
  const args = view.args;
  const rangeParts = [
    args.offset != null ? `offset=${args.offset}` : "",
    args.limit != null ? `limit=${args.limit}` : "",
  ].filter(Boolean);
  const row: Row = {
    label: "Read",
    target: shortPath(str(args.path), view.cwd) + (rangeParts.length ? ` (${rangeParts.join(", ")})` : ""),
    facts: [],
    failed: false,
    handledError: false,
    detail: "",
    output: [],
  };
  if (view.result) row.output = outputLines(resultText(view.result));
  if (view.result && !view.isError) {
    const truncation = truncatedBy(view.result.details);
    if (truncation?.truncated) {
      row.facts.push(`${truncation.outputLines} of ${truncation.totalLines} lines`);
    } else {
      const lines = countLines(payload(resultText(view.result)));
      if (lines > 0) row.facts.push(`${lines} lines`);
    }
  }
  return row;
}

function bashRow(view: View): Row {
  const text = resultText(view.result);
  const row: Row = {
    label: "Bash",
    target: collapse(str(view.args.command)),
    facts: [],
    failed: false,
    handledError: view.result !== undefined && !view.isPartial,
    detail: "",
    output: [],
  };
  if (view.result && !view.isPartial) {
    row.facts.push(...seconds(view.durationMs));
    const exitCode = /Command exited with code (\d+)/.exec(text);
    if (exitCode) row.facts.push(`exit ${exitCode[1]}`);
    else if (/Command timed out/.test(text)) row.facts.push("timed out");
    else if (/Command aborted/.test(text)) row.facts.push("aborted");
    else if (!view.isError) row.facts.push("exit 0");
    const tail = outputLines(payload(text))
      .filter((line) => !/^Command (exited|timed out|aborted|terminated)/.test(line))
      .filter((line) => line !== "(no output)")
      .slice(-2);
    row.detail = tail.join(" · ");
  }
  if (view.result) row.output = outputLines(text);
  return row;
}

/** The edit's diff, always in the row: the first lines as they are, the whole of it behind expand. */
function editRow(view: View): Row {
  const row: Row = {
    label: "Edit",
    target: shortPath(str(view.args.path), view.cwd),
    facts: [],
    failed: false,
    handledError: false,
    detail: "",
    output: [],
  };
  const diff = str(view.result?.details?.diff);
  const body = diffBody(diff, view.theme);
  if (body.length > 0) {
    const { added, removed } = countDiff(diff);
    row.facts.push(`+${added} −${removed}`);
    row.body = body;
  } else {
    row.output = outputLines(resultText(view.result));
  }
  return row;
}

/**
 * A write over an existing file is diffed against the content the `tool_call` hook
 * snapshotted before the tool ran; a new file shows its size.
 */
function writeRow(view: View): Row {
  const content = str(view.args.content);
  const lines = countLines(content);
  const row: Row = {
    label: "Write",
    target: shortPath(str(view.args.path), view.cwd),
    facts: [],
    failed: false,
    handledError: false,
    detail: "",
    output: [],
  };
  if (view.previous === null) {
    row.facts.push(`${lines} ${lines === 1 ? "line" : "lines"}`, "new file");
  } else if (view.previous !== undefined) {
    const { diff } = generateDiffString(view.previous, content);
    const body = diffBody(diff, view.theme);
    if (body.length > 0) {
      const { added, removed } = countDiff(diff);
      row.facts.push(`+${added} −${removed}`);
      row.body = body;
    } else {
      row.facts.push("unchanged");
    }
  } else if (lines > 0) {
    row.facts.push(`${lines} lines`);
  }
  if (!row.body) row.output = outputLines(resultText(view.result));
  return row;
}

function searchTarget(args: Record<string, unknown>, view: View): string {
  const pattern = str(args.pattern);
  const path = str(args.path);
  const where = path && path !== "." ? ` in ${shortPath(path, view.cwd)}` : "";
  return `(${pattern})${where}`;
}

function grepRow(view: View): Row {
  const text = resultText(view.result);
  const row: Row = {
    label: "Grep",
    target: searchTarget(view.args, view),
    facts: [],
    failed: false,
    handledError: false,
    detail: "",
    output: outputLines(text),
  };
  if (view.result && !view.isError) {
    if (!text.trim()) {
      row.facts.push("no matches");
      return row;
    }
    const matches: Array<{ path: string; line: string }> = [];
    for (const line of outputLines(text)) {
      const match = /^(.+?):(\d+):/.exec(line);
      if (match) matches.push({ path: match[1], line: match[2] });
    }
    const files = new Set(matches.map((match) => match.path));
    const capped = cappedBy(view.result.details) ? "+" : "";
    if (matches.length === 0) {
      row.facts.push(`${countLines(payload(text))} lines`);
    } else {
      row.facts.push(`${matches.length}${capped} ${matches.length === 1 && !capped ? "match" : "matches"} in ${files.size} ${files.size === 1 ? "file" : "files"}`);
      row.items = matches.map((match) => `${match.path}:${match.line}`);
    }
  }
  return row;
}

function findRow(view: View): Row {
  const row: Row = {
    label: "Find",
    target: searchTarget(view.args, view),
    facts: [],
    failed: false,
    handledError: false,
    detail: "",
    output: outputLines(resultText(view.result)),
  };
  if (view.result && !view.isError) {
    const count = outputLines(payload(resultText(view.result))).length;
    const capped = cappedBy(view.result.details) ? "+" : "";
    row.facts.push(`${count}${capped} ${count === 1 && !capped ? "file" : "files"}`);
  }
  return row;
}

function lsRow(view: View): Row {
  const row: Row = {
    label: "List",
    target: shortPath(str(view.args.path) || ".", view.cwd),
    facts: [],
    failed: false,
    handledError: false,
    detail: "",
    output: outputLines(resultText(view.result)),
  };
  if (view.result && !view.isError) {
    const count = outputLines(payload(resultText(view.result))).length;
    const capped = cappedBy(view.result.details) ? "+" : "";
    row.facts.push(`${count}${capped} ${count === 1 && !capped ? "entry" : "entries"}`);
  }
  return row;
}

const CODEMODE_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

/** The script's output: the result without pi's "Script completed … Output:" header block. */
function codemodeOutput(result: Result | undefined): string {
  if (!result?.content) return "";
  const [first, ...rest] = result.content;
  const blocks = first?.type === "text" && CODEMODE_HEADER.test(first.text ?? "") ? rest : result.content;
  return blocks
    .filter((block) => block.type === "text" && block.text)
    .map((block) => block.text as string)
    .join("\n");
}

function codemodeCalls(view: View): CodemodeCall[] {
  const calls = view.result?.details?.calls;
  return Array.isArray(calls) ? (calls as CodemodeCall[]) : [];
}

function statusIcon(status: CodemodeCall["status"], theme: Theme): string {
  switch (status) {
    case "running":
      return theme.fg("warning", "…");
    case "ok":
      return theme.fg("success", "✓");
    case "error":
      return theme.fg("error", "✗");
    default:
      return theme.fg("muted", "⊘");
  }
}

/** `read ×2 · bash ×1`: the tools a finished script called, in order of first use. */
function callSummary(calls: CodemodeCall[]): string {
  const order: string[] = [];
  const counts = new Map<string, number>();
  for (const call of calls) {
    if (!counts.has(call.name)) order.push(call.name);
    counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  }
  return order.map((name) => {
    const count = counts.get(name) ?? 0;
    return count === 1 ? name : `${name} ×${count}`;
  }).join(" · ");
}

/** `read ✓ · bash …`: the latest calls with their status, while the script runs. */
function liveCalls(calls: CodemodeCall[], theme: Theme): string {
  return calls
    .slice(-LIVE_CALL_COUNT)
    .map((call) => `${call.name} ${statusIcon(call.status, theme)}`)
    .join(" · ");
}

/** One nested call, as pi's own codemode renderer shows it: status, name, arguments, time, cost, error. */
function callLine(call: CodemodeCall, theme: Theme): string {
  let line = `${statusIcon(call.status, theme)} ${theme.fg("toolTitle", call.name)}`;
  if (call.args) line += ` ${theme.fg("muted", call.args)}`;
  if (call.durationMs !== undefined) line += ` ${theme.fg("dim", milliseconds(call.durationMs))}`;
  if (call.cost) line += ` ${theme.fg("dim", `$${call.cost >= 0.01 ? call.cost.toFixed(2) : call.cost.toPrecision(2)}`)}`;
  if (call.error) line += `\n    ${theme.fg("error", call.error.split("\n").join("\n    "))}`;
  return line;
}

/**
 * Codemode: a compact row like the others — what the script called, how long it
 * took, how much it printed, and its first output line. Live call statuses while
 * it runs; the script, every call and the full output behind expand.
 */
function codemodeRow(view: View): Row {
  const theme = view.theme;
  const calls = codemodeCalls(view);
  const output = codemodeOutput(view.result);
  const scriptLines = countLines(str(view.args.code));
  const row: Row = {
    label: "Codemode",
    target: "",
    facts: [],
    failed: false,
    handledError: true,
    detail: "",
    output: view.expanded ? outputLines(output) : [],
    body: [],
  };
  if (view.isPartial) {
    row.target = calls.length > 0 ? liveCalls(calls, theme) : `${scriptLines}-line script`;
    if (view.startedAt !== undefined) row.facts.push(`${((Date.now() - view.startedAt) / 1000).toFixed(1)}s`);
    return row;
  }
  const settled = view.result !== undefined;
  row.target = calls.length > 0 ? callSummary(calls) : `${scriptLines}-line script`;
  if (settled) {
    row.facts.push(...seconds(view.durationMs));
    const printed = countLines(output);
    if (printed > 0) row.facts.push(`${printed} lines`);
    if (view.result?.details?.fullOutputPath) row.facts.push("truncated");
    if (view.isError) {
      row.failed = true;
      const error = /\nScript error:\n([^\n]*)/.exec(`\n${output}`);
      row.detail = error?.[1] ?? firstLine(output);
    } else {
      row.detail = firstLine(output);
    }
  }
  if (view.expanded) {
    const script = outputLines(str(view.args.code).replace(/\r/g, "").trimEnd()).map((line) => theme.fg("dim", line));
    row.body = [...script, ...calls.flatMap((call) => outputLines(callLine(call, theme)))];
  }
  return row;
}

function describe(view: View): Row {
  const builders: Record<string, (view: View) => Row> = {
    read: readRow,
    bash: bashRow,
    edit: editRow,
    write: writeRow,
    grep: grepRow,
    find: findRow,
    ls: lsRow,
    codemode: codemodeRow,
    ask_user_question: askRow,
  };
  // A tool with no row of its own — an MCP tool, mostly — reads as the generic row.
  const row = (builders[view.name] ?? genericRow)(view);
  if (view.isError && !row.handledError) {
    row.failed = true;
    if (!row.detail) row.detail = firstLine(resultText(view.result));
  }
  return row;
}

/** An MCP tool's name as a title: `mcp__playwright__browser_evaluate` → `playwright/browser_evaluate`; any other name as it is. */
export function toolTitle(name: string): string {
  return name.replace(/^mcp__/, "").replace(/__/g, "/");
}

/** The arguments in a word: a short value as `key="value"`, a long or multi-line one as `key=… (N lines)` — the header stays one line. */
export function argsSummary(args: Record<string, unknown>): string {
  return Object.entries(args)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => {
      const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
      const lines = text.split("\n").length;
      if (lines > 1) return `${key}=… (${lines} lines)`;
      if (text.length > 40) return `${key}=… (${text.length} chars)`;
      return `${key}=${typeof value === "string" && /\s/.test(value) ? `"${text}"` : text}`;
    })
    .join(" ");
}

/** A markdown line as the row shows it: a heading in the accent color, a fence dropped, a link as `text (url)`, a bullet as `•`. */
function markdownLine(line: string, theme: Theme): string | undefined {
  const heading = /^#{1,6}\s+(.*\S)\s*$/.exec(line);
  if (heading) return theme.fg("accent", theme.bold(heading[1]));
  if (/^\s*```/.test(line)) return undefined;
  const link = /^\s*[-*]\s+\[([^\]]+)\]\(([^)]+)\)\s*$/.exec(line);
  if (link) return `• ${link[1]} (${link[2]})`;
  const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
  return (bullet ? `• ${bullet[1]}` : line).replace(/\*\*/g, "");
}

/** A result's text, line by line, as the row shows it: the markup read, code inside fences dim. */
export function markdownLines(text: string, theme: Theme): string[] {
  const lines: string[] = [];
  let inFence = false;
  for (const raw of outputLines(text)) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    const line = markdownLine(raw, theme);
    if (line !== undefined) lines.push(inFence ? theme.fg("dim", line) : line);
  }
  return lines;
}

/**
 * A tool with no row of its own — an MCP tool, mostly: its name as a title, its arguments in a
 * word, its result read as markdown — the first lines until expanded, as every row of the kit.
 */
export function genericRow(view: View): Row {
  const text = resultText(view.result);
  const row: Row = {
    label: toolTitle(view.name),
    target: argsSummary(view.args),
    facts: [],
    failed: false,
    // No convention carries the failure in the text, as bash's exit code does: an error is the row's to mark.
    handledError: false,
    detail: "",
    output: [],
    body: [],
  };
  if (view.result && !view.isPartial) {
    row.facts.push(...seconds(view.durationMs));
    const images = view.result.content?.filter((block) => block.type === "image").length ?? 0;
    if (images > 0) row.facts.push(`${images} image${images > 1 ? "s" : ""}`);
    // An error's first line is the row's detail; the rest of the text stays under it.
    const lines = markdownLines(text, view.theme);
    row.body = view.isError ? lines.slice(1) : lines;
  }
  return row;
}

/** `ask_user_question`: its dialog owns the bottom of the screen, so the transcript keeps one line — the header and the option count while it is open, the answers once it closes. */
export function askRow(view: View): Row {
  const questions = Array.isArray(view.args?.questions) ? (view.args.questions as AskQuestion[]) : [];
  const first = questions[0];
  const subject = questions.length > 1 ? `${questions.length} questions` : str(first?.header) || str(first?.question) || "";
  const options = first && Array.isArray(first.options) ? first.options.length : 0;
  const row: Row = {
    label: "Ask",
    target: subject ? `${subject} · ${options} options` : "",
    facts: [],
    failed: false,
    handledError: false,
    detail: "",
    output: [],
    body: [],
  };
  if (view.result && !view.isPartial) {
    const details = view.result.details as { answers?: AskAnswer[]; cancelled?: boolean } | undefined;
    if (details?.cancelled || resultText(view.result).includes("declined")) row.target = `${subject} → declined`;
    else if (details?.answers?.length) row.target = `${subject} → ${details.answers.map(askAnswer).join(" · ")}`;
    row.facts.push(...seconds(view.durationMs));
    // The envelope stays under expand: the line already carries the answers.
    row.output = [resultText(view.result)];
  }
  return row;
}

type AskQuestion = { header?: string; question?: string; options?: unknown[] };
type AskAnswer = { kind?: string; answer?: string; selected?: string[] };

function askAnswer(answer: AskAnswer): string {
  const picked = answer.kind === "multi" ? [...(answer.selected ?? []), ...(answer.answer ? [answer.answer] : [])] : [answer.answer ?? ""];
  return picked.filter(Boolean).join(", ") || "(no input)";
}

function renderLines(view: View, width: number): string[] {
  const theme = view.theme;
  const pad = " ".repeat(view.outputPad);
  const row = describe(view);
  const settled = view.result !== undefined && !view.isPartial;
  const glyph = settled ? "●" : "○";
  const glyphColor = view.isError ? "error" : settled ? "success" : "warning";
  const head = `${theme.fg(glyphColor, glyph)} ${theme.fg("toolTitle", theme.bold(row.label))} `;
  const factsText = row.facts.length ? theme.fg("muted", ` · ${row.facts.join(" · ")}`) : "";
  const failedText = row.failed ? theme.fg("error", " · failed") : "";
  const budget = width - pad.length - visibleWidth(head) - visibleWidth(factsText) - visibleWidth(failedText);
  const line = pad + head + fitLeft(row.target, budget) + (row.target ? factsText : factsText.replace(/^ /, "")) + failedText;
  const lines = [truncateToWidth(line, width, "…")];
  const indent = `${pad}  `;
  const detailBudget = Math.max(0, width - visibleWidth(indent));
  const body = row.body ?? [];
  if (view.expanded) {
    for (const bodyLine of body.slice(0, MAX_EXPANDED_LINES)) {
      lines.push(indent + truncateToWidth(bodyLine, detailBudget, "…"));
    }
    if (body.length > MAX_EXPANDED_LINES) {
      lines.push(indent + theme.fg("muted", `… ${body.length - MAX_EXPANDED_LINES} more lines`));
    }
    for (const outputLine of row.output.slice(0, MAX_EXPANDED_LINES)) {
      lines.push(indent + truncateToWidth(theme.fg("toolOutput", outputLine), detailBudget, "…"));
    }
    if (row.output.length > MAX_EXPANDED_LINES) {
      lines.push(indent + theme.fg("muted", `… ${row.output.length - MAX_EXPANDED_LINES} more lines`));
    }
    return lines;
  }
  for (const bodyLine of body.slice(0, COLLAPSED_DIFF_LINES)) {
    lines.push(indent + truncateToWidth(bodyLine, detailBudget, "…"));
  }
  if (body.length > COLLAPSED_DIFF_LINES) {
    lines.push(indent + theme.fg("muted", `… ${body.length - COLLAPSED_DIFF_LINES} more lines`));
  }
  const detail = row.items ? packItems(row.items, detailBudget) : row.detail;
  if (detail) {
    lines.push(indent + truncateToWidth(theme.fg("dim", detail), detailBudget, "…"));
  }
  return lines;
}

export default function (pi: ExtensionAPI) {
  /** File contents before `write` replaces them, by tool call id. The write row consumes its entry. */
  const beforeWrite = new Map<string, string | null>();
  pi.on("tool_call", async (event, ctx) => {
    if (!isToolCallEventType("write", event)) return;
    const path = event.input.path;
    const absolute = isAbsolute(path) ? path : resolve(ctx.cwd, path);
    let previous: string | null = null;
    try {
      previous = readFileSync(absolute, "utf8");
    } catch {
      previous = null;
    }
    if (beforeWrite.size >= MAX_SNAPSHOTS) {
      const oldest = beforeWrite.keys().next().value;
      if (oldest !== undefined) beforeWrite.delete(oldest);
    }
    beforeWrite.set(event.toolCallId, previous);
  });

  /** The kit's own shell for a tool: the call and the result share one view, drawn by `renderLines`. */
  const selfShell = (toolName: string): ToolRenderers => ({
    renderShell: "self",
    renderCall(args, theme, context) {
        const state = context.state as { view?: View };
        const view: View = state.view ?? (state.view = {} as View);
        view.name = toolName;
        view.args = args as Record<string, unknown>;
        view.cwd = context.cwd;
        view.theme = theme as Theme;
        view.outputPad = context.outputPad;
        view.expanded = context.expanded;
        view.isPartial = context.isPartial;
        view.isError = context.isError;
        view.durationMs = context.durationMs;
        if (context.executionStarted && view.startedAt === undefined) view.startedAt = Date.now();
        return {
          render: (width: number) => renderLines(view, width),
          invalidate: () => {},
        };
      },
      renderResult(result, options, theme, context) {
        const state = context.state as { view?: View };
        const view: View = state.view ?? (state.view = {} as View);
        view.result = result as Result;
        view.theme = theme as Theme;
        view.expanded = options.expanded;
        view.isPartial = context.isPartial;
        view.isError = context.isError;
        view.durationMs = context.durationMs;
        if (view.name === "write" && view.previous === undefined && beforeWrite.has(context.toolCallId)) {
          view.previous = beforeWrite.get(context.toolCallId) ?? null;
          beforeWrite.delete(context.toolCallId);
        }
        return {
          render: () => [] as string[],
          invalidate: () => {},
        };
      },
    });
  pi.registerToolRenderer((toolName, next) => {
    // A tool with a renderer of its own keeps it (subagent, plan_next); one without — an MCP tool,
    // mostly — gets the kit's row instead of pi's box, with its markdown read. ask_user_question is
    // shadowed on purpose: the dialog package draws a preview in the transcript, and its dialog already
    // takes most of the screen — the transcript keeps one line for it.
    if (STYLED_TOOLS.has(toolName) || toolName === "ask_user_question") return selfShell(toolName);
    return next() ?? selfShell(toolName);
  });
}
