/**
 * plan-flow — keeps the grilling flow honest at its last step. The model writes
 * the plan to .pikit/plans/<name>.md as `status: draft` and is then supposed to
 * ask the execution question through `ask_user_question`; GLM regularly ends the
 * turn with a summary instead (observed: twelve rounds asked, the plan written,
 * then a text message and silence). When a run wrote a draft plan and ended
 * without the question, this continues the run once with a hidden instruction
 * to ask it. Everything else is left alone: an approved plan, a question already
 * asked, a second nudge in the same run.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";

export const PLAN_FLOW_CUSTOM_TYPE = "plan-flow.nudge";
export const PLAN_QUESTION_CUSTOM_TYPE = "plan-flow.question";

/** Hidden; the model sees it as the next message, the user does not. */
export const PLAN_QUESTION_TEXT =
	"The plan file is written as a draft, and the turn ended without the execution question. " +
	"Ask it now through `ask_user_question`: the four options of the grilling skill — Approve as proposed (Recommended), " +
	"Approve, I'll adjust, I'll do it myself, Not yet — and nothing else in this turn.";

export interface PlanFlowState {
	/** The plan a run wrote and nobody has asked about yet. */
	pendingPlan: string | undefined;
	/** One nudge per run: a model that ignores the instruction is left alone. */
	nudged: boolean;
}

export function createPlanFlowState(): PlanFlowState {
	return { pendingPlan: undefined, nudged: false };
}

/** `.pikit/plans/<name>.md`, as the write or edit tool names it. */
export function isPlanPath(filePath: unknown): filePath is string {
	return typeof filePath === "string" && /(?:^|[\\/])\.pikit[\\/]plans[\\/][^\\/]+\.md$/.test(filePath);
}

/** `status:` from the plan's frontmatter; undefined when the file or the field is missing. */
export function planStatus(path: string): string | undefined {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
	if (!match) return undefined;
	const status = /^status:\s*(\S+)\s*$/m.exec(match[1]);
	return status?.[1];
}

/**
 * What the turn's tool calls mean for the flow: a plan written, a question
 * asked. Pure, so the handler below stays thin.
 */
export function trackCalls(state: PlanFlowState, calls: ReadonlyArray<{ name: string; arguments?: unknown }>): void {
	for (const call of calls) {
		if (call.name === "ask_user_question") state.pendingPlan = undefined;
		const path = (call.arguments as { path?: unknown } | undefined)?.path;
		if ((call.name === "write" || call.name === "edit") && isPlanPath(path)) state.pendingPlan = path;
	}
}

/**
 * Whether to nudge: the run wrote a draft plan, the turn ended without tool
 * calls, no nudge yet. A true marks the nudge, so a model that ignores the
 * instruction is left alone.
 */
export function shouldNudge(state: PlanFlowState, toolCallsInTurn: number, resolvePath: (p: string) => string): boolean {
	if (state.nudged || toolCallsInTurn > 0 || state.pendingPlan === undefined) return false;
	if (planStatus(resolvePath(state.pendingPlan)) !== "draft") {
		state.pendingPlan = undefined;
		return false;
	}
	state.nudged = true;
	return true;
}

export default function planFlow(pi: ExtensionAPI): void {
	const state = createPlanFlowState();

	pi.on("agent_start", () => {
		state.pendingPlan = undefined;
		state.nudged = false;
	});

	pi.on("turn_end", (event, ctx) => {
		const calls = event.message.role === "assistant" ? event.message.content.filter((item): item is Extract<typeof item, { type: "toolCall" }> => item.type === "toolCall") : [];
		trackCalls(state, calls);
		if (!shouldNudge(state, calls.length, (p) => resolve(ctx.cwd, p))) return undefined;
		const entries: SessionBoundaryDraft[] = [
			...event.entries,
			{ type: "custom", customType: PLAN_FLOW_CUSTOM_TYPE, data: { path: state.pendingPlan } },
			{ type: "custom_message", customType: PLAN_QUESTION_CUSTOM_TYPE, content: PLAN_QUESTION_TEXT, display: false },
		];
		return { entries, continue: true };
	});

	pi.registerEntryRenderer<{ path?: string }>(PLAN_FLOW_CUSTOM_TYPE, (entry, _options, theme) => new Text(theme.fg("dim", `plan-flow: draft written, execution question asked for (${entry.data?.path ?? "?"})`), 0, 0));
}
