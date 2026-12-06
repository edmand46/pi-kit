/**
 * Spike extension: proves the three pi mechanisms glm relies on.
 * Not shipped; loaded only by test/glm/pi-contract.test.ts.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const SPIKE_CONTINUE_TEXT =
	"Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.";

interface SpikeState {
	continued: boolean;
	edited: boolean;
}

export default function (pi: ExtensionAPI) {
	const state: SpikeState = { continued: false, edited: false };

	pi.on("before_provider_request", (event) => {
		const payload = event.payload as Record<string, unknown>;
		const thinking = payload.thinking as { type?: string } | undefined;
		const marker = { ...((payload.metadata as object) ?? {}), originalThinking: thinking?.type ?? null };
		if (thinking?.type === "disabled") {
			payload.thinking = { type: "enabled", clear_thinking: false };
		}
		payload.metadata = marker;
		return payload;
	});

	pi.on("turn_end", (event) => {
		if (event.message.role === "assistant" && event.message.stopReason === "length" && !state.continued) {
			state.continued = true;
			return {
				entries: [
					{ type: "custom_message", customType: "glm.spike-continue", content: SPIKE_CONTINUE_TEXT, display: false },
				],
				continue: true,
			};
		}
		if (event.toolResultEntryIds.length > 0 && !state.edited) {
			state.edited = true;
			return {
				entries: [
					{
						type: "context_edit",
						targetId: event.toolResultEntryIds[0],
						replacement: { content: [{ type: "text", text: "[cleared]" }] },
					},
				],
			};
		}
		return undefined;
	});
}
