/**
 * Output window observation. pi already fits `max_tokens` into the context
 * window (`clampMaxTokensToContext` in pi-ai: at least 4096 tokens of margin,
 * up to 15% of the input, and a 32768 floor for the answer when that fits).
 * glm does not rewrite that value; it records what pi sent so `/glm` can show
 * how much room the answer had, and so `continue` can refuse to resume a
 * truncated response into a window with no room left.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { contextPressure } from "./settings.ts";
import type { OutputWindowRecord } from "./state.ts";

const MAX_TOKEN_FIELDS = ["max_tokens", "max_completion_tokens"] as const;

/** `max_tokens` of the outgoing payload, or undefined when the request carries none. */
export function requestedMaxTokens(payload: unknown): number | undefined {
	if (typeof payload !== "object" || payload === null) return undefined;
	const body = payload as Record<string, unknown>;
	for (const field of MAX_TOKEN_FIELDS) {
		if (typeof body[field] === "number") return body[field];
	}
	return undefined;
}

/** `model` of the outgoing payload: under a virtual selection the physical model pi routed to. */
export function requestedModelId(payload: unknown): string | undefined {
	if (typeof payload !== "object" || payload === null) return undefined;
	const id = (payload as Record<string, unknown>).model;
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

export function observeOutput(pi: ExtensionAPI, ctx: ExtensionContext, model: Model<any>, payload: unknown): OutputWindowRecord {
	const usage = ctx.getContextUsage();
	return {
		maxTokens: requestedMaxTokens(payload),
		estimatedUsage: usage?.tokens ?? undefined,
		pressure: contextPressure(pi, model, usage?.tokens),
		at: Date.now(),
	};
}
