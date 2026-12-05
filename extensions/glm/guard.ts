/**
 * Request guard for GLM models with forced thinking (GLM-5.4 and later reject
 * `thinking: { type: "disabled" }`). pi itself never sends `disabled` for these
 * models because it clamps a hidden "off" level to a visible one; the guard
 * covers other extensions, SDK callers and any future path that does.
 */
import type { Model } from "@earendil-works/pi-ai";
import { thinkingCannotBeDisabled } from "./state.ts";

export interface GuardResult {
	payload: unknown;
	changed: boolean;
	originalThinking: unknown;
}

const UNCHANGED: GuardResult = { payload: undefined, changed: false, originalThinking: undefined };

/**
 * Returns the payload to send. `undefined` means "unchanged" — handlers that
 * follow see the original payload.
 */
export function guardThinking(payload: unknown, model: Model<any> | undefined, enabled: boolean): GuardResult {
	if (!enabled || !model || !thinkingCannotBeDisabled(model) || typeof payload !== "object" || payload === null) {
		return UNCHANGED;
	}
	const body = payload as Record<string, unknown>;
	const thinking = body.thinking;
	if (!isDisabled(thinking)) return UNCHANGED;
	return {
		payload: { ...body, thinking: { type: "enabled", clear_thinking: false } },
		changed: true,
		originalThinking: thinking,
	};
}

function isDisabled(thinking: unknown): boolean {
	return typeof thinking === "object" && thinking !== null && (thinking as { type?: unknown }).type === "disabled";
}
