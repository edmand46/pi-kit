/**
 * swarm — `/swarm on|off`: while it is on, every run's system prompt carries a
 * delegation policy, so the model delegates reading to `explorer` and batches
 * independent questions into one `subagent` call instead of doing everything in
 * the main context. `/swarm <task>` turns it on, sends the task and turns it off
 * when the run settles — as Kimi Code's `/swarm` does. Unlike a gate, nothing is
 * forced: the policy is one prompt section, and a model may ignore it. The mode
 * is a custom entry, so `/reload` restores it; the footer shows it.
 *
 * Implementation is not delegated here: `worker`, `solver` and `reviewer` still need an
 * approved plan, and the policy says so, or the model spends calls on
 * delegations the subagent extension rejects.
 */
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Text } from "@earendil-works/pi-tui";

export const SWARM_COMMAND = "swarm";
export const SWARM_CUSTOM_TYPE = "swarm.mode";
export const SWARM_STATUS_KEY = "swarm";
/** The policy's tag in the structured system prompt; pi wraps the section in it. */
export const POLICY_TAG = "delegation-policy";

export type SwarmMode = "off" | "on" | "task";

export interface SwarmState {
	mode: SwarmMode;
}

export function createSwarmState(mode: SwarmMode = "off"): SwarmState {
	return { mode };
}

export function isSwarmMode(value: unknown): value is SwarmMode {
	return value === "off" || value === "on" || value === "task";
}

export type SwarmArgs = { kind: "toggle" } | { kind: "set"; mode: "on" | "off" } | { kind: "task"; task: string };

/** `on` and `off` in any case set the mode, nothing toggles it, anything else is a task. */
export function parseSwarmArgs(args: string): SwarmArgs {
	const trimmed = args.trim();
	if (trimmed === "") return { kind: "toggle" };
	const lower = trimmed.toLowerCase();
	if (lower === "on") return { kind: "set", mode: "on" };
	if (lower === "off") return { kind: "set", mode: "off" };
	return { kind: "task", task: trimmed };
}

/** A bare `/swarm`: anything on goes off, off goes on. */
export function toggledMode(mode: SwarmMode): "on" | "off" {
	return mode === "off" ? "on" : "off";
}

/**
 * The mode a command leaves: `undefined` when nothing changes. A task turns the
 * mode on only from `off` — a mode that is already on is kept, so `on` survives
 * the task and an earlier `task` keeps its one run. `on` during a task makes it stay.
 */
export function nextMode(mode: SwarmMode, args: SwarmArgs): SwarmMode | undefined {
	if (args.kind === "toggle") return toggledMode(mode);
	if (args.kind === "set") return args.mode === mode ? undefined : args.mode;
	return mode === "off" ? "task" : undefined;
}

/** The mode of the latest `swarm.mode` entry; `off` when there is none or it cannot be read. */
export function restoreMode(entries: ReadonlyArray<SessionEntry>): SwarmMode {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== SWARM_CUSTOM_TYPE) continue;
		const mode = (entry.data as { mode?: unknown } | undefined)?.mode;
		return isSwarmMode(mode) ? mode : "off";
	}
	return "off";
}

/** The footer's text; undefined clears it. */
export function statusText(mode: SwarmMode): string | undefined {
	if (mode === "on") return "swarm: on";
	if (mode === "task") return "swarm: on for this task";
	return undefined;
}

/** The transcript line for a mode change. */
export function modeLine(mode: SwarmMode): string {
	if (mode === "on") return "swarm: on — reading goes to explorer, independent questions in one call; /swarm off";
	if (mode === "task") return "swarm: on for this task — off when the run settles";
	return "swarm: off";
}

/** The policy, as the model reads it under the `<delegation-policy>` tag. Counts and names it can check. */
export const DELEGATION_POLICY = [
	"Swarm mode is on: delegate before doing.",
	"- Reading: facts from 3+ files you have not opened, or an unfamiliar area → one `explorer` call first; ask for compressed facts with path:line.",
	"- Independent questions: 2+ → ONE `subagent` call in `tasks` mode (up to 4 at once), never one after another.",
	"- Keep here: a single-file change, a question one file answers, anything that needs this conversation's context.",
	"- Implementation is not delegated in swarm mode: edit here, or go through the grilling flow (plan → approve → flow runs it). Do not call worker, solver or reviewer without a spec.",
	"- Children start empty: goal, paths and output format go in the task; only the final message comes back.",
].join("\n");

type UiContext = Pick<ExtensionContext, "hasUI" | "ui">;

export default function swarm(pi: ExtensionAPI): void {
	const state = createSwarmState();
	// The mode is read from the entries once per factory run: in `session_start`
	// when the TUI emits it, otherwise at the first run — an SDK session without
	// it would otherwise start every run with the mode it was created with.
	let restored = false;

	const restore = (ctx: Pick<ExtensionContext, "sessionManager">): void => {
		state.mode = restoreMode(ctx.sessionManager.getEntries());
		restored = true;
	};

	/** A mode change: the state, the entry that carries it across `/reload`, the footer. */
	const apply = (mode: SwarmMode, ctx: UiContext): void => {
		state.mode = mode;
		pi.appendEntry(SWARM_CUSTOM_TYPE, { mode });
		if (ctx.hasUI) ctx.ui.setStatus(SWARM_STATUS_KEY, statusText(mode));
	};

	pi.on("session_start", async (_event, ctx) => {
		restore(ctx);
		if (ctx.hasUI) ctx.ui.setStatus(SWARM_STATUS_KEY, statusText(state.mode));
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!restored) restore(ctx);
		if (state.mode !== "off") event.systemPromptOptions.sections[POLICY_TAG] = DELEGATION_POLICY;
		else delete event.systemPromptOptions.sections[POLICY_TAG];
	});

	// The task mode lasts one run. An aborted run leaves it on, as Kimi's does:
	// only a run that settles turns it off.
	pi.on("agent_settled", (event, ctx) => {
		if (state.mode !== "task" || event.aborted) return;
		apply("off", ctx);
	});

	pi.registerCommand(SWARM_COMMAND, {
		description: "Swarm mode: /swarm on, /swarm off, or /swarm <task> — on for that task",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const words = ["on", "off"].filter((word) => word.startsWith(prefix.toLowerCase()));
			return words.length > 0 ? words.map((word) => ({ value: word, label: word })) : null;
		},
		handler: async (args, ctx) => {
			const parsed = parseSwarmArgs(args);
			const next = nextMode(state.mode, parsed);
			if (next === undefined) {
				if (parsed.kind === "set") ctx.ui.notify(`swarm is already ${parsed.mode}`, "info");
			} else {
				apply(next, ctx);
			}
			if (parsed.kind === "task") pi.sendUserMessage(parsed.task, { deliverAs: "followUp" });
		},
	});

	pi.registerEntryRenderer<{ mode?: unknown }>(SWARM_CUSTOM_TYPE, (entry, _options, theme) =>
		new Text(theme.fg("dim", modeLine(isSwarmMode(entry.data?.mode) ? entry.data.mode : "off")), 0, 0),
	);
}
