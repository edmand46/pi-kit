/**
 * Output-limit continue. When a response is cut by the output limit, ZCode
 * resumes the model with a fixed hidden instruction instead of leaving a
 * truncated answer in the transcript. glm does the same at `turn_end`: the
 * instruction is queued as an invisible custom message and the run continues
 * in the same turn, at most `maxPerTurn` times per run.
 *
 * pi clamps `max_tokens` to the room left in the window, so a response cut by
 * the limit near the window edge would be cut again. A continue is skipped
 * when the next request has less than `minRoomTokens` of output room.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { GlmConfig } from "./config.ts";

export const CONTINUE_TEXT =
	"Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.";

export const CONTINUE_CUSTOM_TYPE = "glm.continue";

/** pi's fixed safety margin in `clampMaxTokensToContext`. */
const PI_CONTEXT_SAFETY_TOKENS = 4096;

export type ContinueSkip = "not_length" | "disabled" | "max_per_turn" | "no_room";

export interface ContinueDecision {
	continue: boolean;
	skipped?: ContinueSkip;
	/** Output room the next request is expected to have. */
	room: number | undefined;
}

/** Approximate output room of the next request: window minus context minus pi's fixed margin. */
export function outputRoom(model: Model<any> | undefined, contextTokens: number | null | undefined): number | undefined {
	const window = model?.contextWindow ?? 0;
	if (!(window > 0) || contextTokens === undefined || contextTokens === null) return undefined;
	return Math.max(0, window - contextTokens - PI_CONTEXT_SAFETY_TOKENS);
}

export function shouldContinue(message: AgentMessage, settings: GlmConfig["continue"], continuedSoFar: number, room: number | undefined): ContinueDecision {
	if (message.role !== "assistant" || message.stopReason !== "length") return { continue: false, skipped: "not_length", room };
	if (!settings.enabled) return { continue: false, skipped: "disabled", room };
	if (continuedSoFar >= settings.maxPerTurn) return { continue: false, skipped: "max_per_turn", room };
	if (room !== undefined && room < settings.minRoomTokens) return { continue: false, skipped: "no_room", room };
	return { continue: true, room };
}
