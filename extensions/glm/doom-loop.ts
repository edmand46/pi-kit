/**
 * Doom-loop reminder. A model that calls the same tool with the same input
 * again and again gets the same answer again and again; ZCode breaks the loop
 * with a reminder that names the tool and the repeat count — never the input.
 * glm appends it to the content of the repeat-th result, so it is persisted,
 * visible in the transcript, and read by the model with the next request.
 */
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { GlmConfig } from "./config.ts";
import type { GlmState } from "./state.ts";

export interface DoomLoopDecision {
	/** Result content with the reminder appended, to be returned from `tool_result`. */
	content?: ToolResultEvent["content"];
	reminder?: string;
}

/** JSON with sorted object keys, so argument order does not hide a repeat. */
export function stableJson(value: unknown): string {
	return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]));
	}
	return value;
}

export function callKey(toolName: string, input: unknown): string {
	return `${toolName}\n${stableJson(input)}`;
}

export function reminderText(toolName: string, count: number): string {
	return `<system-reminder>glm: ${toolName} has now been called ${count} times in a row with identical arguments. The same call will return the same result. Change the arguments or the approach, or tell the user what is blocking you.</system-reminder>`;
}

/**
 * Feed one tool result to the streak tracker. Returns the content to store when
 * this result is the one that earns a reminder.
 */
export function trackToolResult(event: ToolResultEvent, settings: GlmConfig["doomLoop"], state: GlmState): DoomLoopDecision {
	if (!settings.enabled) return {};
	const key = callKey(event.toolName, event.input);
	if (key === state.streakKey) {
		state.streakCount += 1;
	} else {
		state.streakKey = key;
		state.streakCount = 1;
		state.streakToolName = event.toolName;
	}
	const count = state.streakCount;
	if (count < settings.threshold || count % settings.threshold !== 0) return {};
	if (state.remindersThisTurn >= settings.maxRemindersPerTurn) return {};
	state.remindersThisTurn += 1;
	state.remindersTotal += 1;
	const reminder = reminderText(event.toolName, count);
	return { content: [...event.content, { type: "text", text: reminder }], reminder };
}
