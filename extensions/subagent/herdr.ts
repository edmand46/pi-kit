/**
 * Herdr integration for the subagent tool. Inside a Herdr core terminal
 * (`HC_TERMINAL_ID` in the environment, `hc` on the PATH) every child runs as a
 * core terminal of its own — `hc run` with the parent as its parent — so Herdr
 * lists it as a helper under the agent's tab, `terminal.peek` shows its screen
 * and `hc kill` ends it. The child's screen is a live digest of its JSON event
 * stream (`preview.mjs`), and the parent reads the same stream from the file
 * `tee` writes. Outside Herdr the tool spawns `pi` directly, as before.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { runStatePath, writeRunState } from "./state-file.ts";

const HC_TIMEOUT_MS = 10_000;

/** Whether this pi runs in a Herdr core terminal: the core marks every terminal it starts. */
export function isHerdrTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
	return typeof env.HC_TERMINAL_ID === "string" && env.HC_TERMINAL_ID.length > 0;
}

/** `hc` on the PATH, or undefined. Resolved once per process. */
export function findHc(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const cached = (findHc as { cached?: string | undefined }).cached;
	if (cached !== undefined) return cached || undefined;
	const found = (env.PATH ?? "")
		.split(path.delimiter)
		.filter(Boolean)
		.map((dir) => path.join(dir, "hc"))
		.find((file) => {
			try {
				fs.accessSync(file, fs.constants.X_OK);
				return true;
			} catch {
				return false;
			}
		});
	(findHc as { cached?: string | undefined }).cached = found ?? "";
	return found;
}

/** Children as Herdr terminals: only inside a Herdr terminal with `hc` available, and not turned off (`PIKIT_SUBAGENT_HERDR=0`, as the tests do). */
export function herdrMode(env: NodeJS.ProcessEnv = process.env): { hc: string; parentTerminal: string } | undefined {
	if (env.PIKIT_SUBAGENT_HERDR === "0") return undefined;
	if (!isHerdrTerminal(env)) return undefined;
	const hc = findHc(env);
	return hc ? { hc, parentTerminal: env.HC_TERMINAL_ID as string } : undefined;
}

/** A live-terminal name `hc run` accepts: 1–32 of a-z 0-9 - _, unique among live terminals. */
export function hcName(agent: string, index: number, runId: string): string {
	const safe = agent.replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "agent";
	return `pi-${safe}-${index}-${runId}`.slice(0, 32);
}

/** The words of a text as terminal names allow them: lower-case letters, digits and dashes. */
export function slug(text: string): string {
	return text
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-zA-Z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.toLowerCase();
}

/** A child's terminal name from its agent and its task's title: `explorer-rewrite-the-status-line`. Without a title, `hcName`. */
export function hcTitleName(agent: string, title: string | undefined, index: number, runId: string): string {
	// A heading or a "Task 3 —" prefix is markup, not a name.
	const words = title?.replace(/^#+\s*/, "").replace(/^task\s+\d+\s*[—–:.-]+\s*/i, "");
	const base = words ? `${slug(agent)}-${slug(words)}`.replace(/^-+|-+$/g, "") : "";
	const name = base && base !== slug(agent) ? base : hcName(agent, index, runId);
	// Cut at a word's end when the limit falls inside one.
	const cut = name.slice(0, 32);
	return cut.length < name.length && cut.includes("-") ? cut.slice(0, cut.lastIndexOf("-")).replace(/-+$/, "") || cut : cut;
}

/** Names for a run's children, each from its agent and title, unique among them and among the live terminals. */
export function hcNames(tasks: { agent: string; title?: string }[], taken: Iterable<string> = [], runId = "x"): string[] {
	const used = new Set(taken);
	return tasks.map((task, index) => {
		let name = hcTitleName(task.agent, task.title, index + 1, runId);
		if (used.has(name)) {
			const stem = name.slice(0, 29 - String(index + 1).length);
			name = `${stem}-${index + 1}`;
			for (let n = 2; used.has(name); n++) name = `${stem}-${index + 1}-${n}`.slice(0, 32);
		}
		used.add(name);
		return name;
	});
}

/** The names of the live terminals, so a run's names never collide with them. */
export async function hcLiveNames(hc: string, cwd: string): Promise<Set<string>> {
	try {
		const { code, stdout } = await hcExec(hc, ["ls", "--json"], cwd);
		if (code !== 0) return new Set();
		return new Set((JSON.parse(stdout).terminals ?? []).map((terminal: { name?: string }) => terminal.name).filter(Boolean));
	} catch {
		return new Set();
	}
}

/** What becomes of a child's terminal once the run is over: removed at the end, kept, or removed as each child exits. */
export type HerdrKeep = "until-end" | "always" | "never";

/** `subagent.herdr.keep` in settings.json, or `PIKIT_SUBAGENT_KEEP`; `until-end` by default. */
export function herdrKeep(settings: unknown, env: NodeJS.ProcessEnv = process.env): HerdrKeep {
	const fromSettings = (settings as { subagent?: { herdr?: { keep?: string } } } | undefined)?.subagent?.herdr?.keep;
	const value = env.PIKIT_SUBAGENT_KEEP ?? fromSettings;
	return value === "always" || value === "never" ? value : "until-end";
}

/** OSC 7501, the program status Herdr's agents list shows: pi as working, on a message. */
export function programStatus(message: string): string {
	return `\x1b]7501;state=working:app=pi:msg=${Buffer.from(message, "utf8").toString("base64")}\x1b\\`;
}

/** Removes finished child terminals and forgets them in the run's state, so no list keeps showing them. */
export async function forgetTerminals(hc: string, cwd: string, agentDir: string, runId: string, terminals: string[]): Promise<void> {
	for (const terminal of terminals) await hcExec(hc, ["rm", terminal], cwd);
	const file = runStatePath(agentDir, runId);
	try {
		const state = JSON.parse(await fs.promises.readFile(file, "utf8"));
		for (const child of state.children ?? []) if (terminals.includes(child.terminal)) child.terminal = null;
		writeRunState(agentDir, state);
	} catch {
		/* the run's record is gone already */
	}
}

export interface HerdrCommand {
	hc: string;
	name: string;
	cwd: string;
	agent: string;
	runId: string;
	/** The plan row the task implements, for the labels. */
	taskRow?: number;
	/** Remove the terminal as soon as it exits (`keep: never`). */
	rm?: boolean;
	/** The child pi's invocation, as `getPiInvocation` resolves it: an executable and its arguments. */
	piInvocation: { command: string; args: string[] };
	eventsPath: string;
	previewPath: string;
	nodePath: string;
	/** Environment the child needs from the parent: the core spawns it, so nothing is inherited. */
	env: Record<string, string>;
}

/**
 * `hc run` for one child: a background terminal, no notes typed into the parent,
 * labelled for Herdr's lists, running `pi … | tee events.jsonl | node preview.mjs`
 * under `bash -o pipefail`, so the exit status is pi's.
 */
export function buildHerdrArgv(command: HerdrCommand): string[] {
	const script = 'set -o pipefail; "$@" 2>&1 | tee "$PIKIT_EVENTS" | "$PIKIT_NODE" "$PIKIT_PREVIEW"';
	const envAssignments = ["PIKIT_SUBAGENT=1", `PIKIT_EVENTS=${command.eventsPath}`, `PIKIT_PREVIEW=${command.previewPath}`, `PIKIT_NODE=${command.nodePath}`];
	for (const [key, value] of Object.entries(command.env)) envAssignments.push(`${key}=${value}`);
	return [
		command.hc,
		"run",
		"--json",
		"--bg",
		"--no-notify",
		"--name",
		command.name,
		"--cwd",
		command.cwd,
		"--label",
		`herdr.agent=${command.agent}`,
		"--label",
		`herdr.run=${command.runId}`,
		...(command.taskRow !== undefined ? ["--label", `herdr.task=${command.taskRow}`] : []),
		...(command.rm ? ["--rm"] : []),
		"--",
		"env",
		...envAssignments,
		"bash",
		"-c",
		script,
		"pi-subagent",
		command.piInvocation.command,
		...command.piInvocation.args,
	];
}

/** The first line of `hc run --json`: the terminal it made, or the reason it did not. */
export function parseHcRun(stdout: string): { address: string } | { error: string } {
	const line = stdout.split("\n").find((candidate) => candidate.trim().startsWith("{"));
	if (!line) return { error: stdout.trim() || "hc run printed nothing" };
	try {
		const parsed = JSON.parse(line) as { address?: unknown; error?: unknown; wait?: { exit_code?: unknown; reason?: unknown } };
		if (typeof parsed.address === "string" && parsed.address.length > 0) return { address: parsed.address };
		return { error: typeof parsed.error === "string" ? parsed.error : `hc run made no terminal${parsed.wait ? ` (${parsed.wait.reason})` : ""}` };
	} catch {
		return { error: `hc run: ${line.slice(0, 200)}` };
	}
}

/** What `hc get` says about a terminal. */
export interface HcTerminalState {
	state: "live" | "finished" | string;
	exit_code: number | null;
	status?: string | null;
	title?: string;
}

export function parseHcGet(stdout: string): HcTerminalState | undefined {
	try {
		const parsed = JSON.parse(stdout) as Partial<HcTerminalState>;
		if (typeof parsed.state !== "string") return undefined;
		return { state: parsed.state, exit_code: typeof parsed.exit_code === "number" ? parsed.exit_code : null, status: parsed.status, title: parsed.title };
	} catch {
		return undefined;
	}
}

/** One `hc` call; rejects when hc cannot run. A nonzero exit resolves with its output, as a reason. */
export function hcExec(hc: string, args: string[], cwd: string, timeoutMs = HC_TIMEOUT_MS): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(hc, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		const stdout: string[] = [];
		const stderr: string[] = [];
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`hc ${args.join(" ")} timed out after ${timeoutMs} ms`));
		}, timeoutMs);
		child.stdout.on("data", (data) => stdout.push(data.toString()));
		child.stderr.on("data", (data) => stderr.push(data.toString()));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout: stdout.join(""), stderr: stderr.join("") });
		});
	});
}

/** A tool call as one short line: the tool's name and the argument that names its target. */
export function summarizeCall(name: string, args: Record<string, unknown> | undefined): string {
	const a = args ?? {};
	const first = (value: unknown): string => (typeof value === "string" ? value.trim().split("\n")[0] : "");
	// What a call targets: its command, pattern, query or URL first, then the file it names.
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

// --- plan files, for the graph ---

export interface PlanTask {
	n: number;
	title: string;
	files: string[];
	agent: string;
	dependsOn: number[];
	acceptance: string;
}

export interface Plan {
	path: string;
	title: string;
	status: string;
	tasks: PlanTask[];
}

/** The Tasks table of a plan written by the grilling skill: `| # | Task | Files | Agent | Depends on | Acceptance |`. */
export function parsePlan(text: string, planPath: string): Plan {
	const { frontmatter } = parseFrontmatter<Record<string, unknown>>(text);
	const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? path.basename(planPath, ".md");
	const tasks: PlanTask[] = [];
	const rows = text.split("\n").filter((line) => /^\|\s*\d+\s*\|/.test(line));
	for (const row of rows) {
		const cells = row.split("|").slice(1, -1).map((cell) => cell.trim());
		if (cells.length < 5) continue;
		const n = Number.parseInt(cells[0], 10);
		if (!Number.isInteger(n)) continue;
		const dependsOn = cells[4]
			.split(/[,\s]+/)
			.filter((cell) => /^\d+$/.test(cell))
			.map(Number);
		tasks.push({
			n,
			title: cells[1].replace(/`/g, ""),
			files: cells[2]
				.split(/[,\s]+/)
				.filter(Boolean)
				.map((file) => file.replace(/`/g, "")),
			agent: cells[3].replace(/`/g, ""),
			dependsOn,
			acceptance: cells[5]?.replace(/`/g, "") ?? "",
		});
	}
	return { path: planPath, title, status: typeof frontmatter.status === "string" ? frontmatter.status : "", tasks };
}

/** The plan row a task text implements: `/execute` passes the row's `### Task N` section. */
export function taskRowOf(task: string): number | undefined {
	const match = /^#{2,4}\s+Task\s+(\d+)\b/.exec(task.trim());
	return match ? Number.parseInt(match[1], 10) : undefined;
}
