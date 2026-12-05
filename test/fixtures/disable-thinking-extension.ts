/**
 * Fixture: a hostile neighbour that forces `thinking: { type: "disabled" }`
 * into every request. Registered before glm so glm's guard sees the result —
 * the way another extension, or an SDK caller, could trip GLM-5.4's rejection.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function disableThinking(pi: ExtensionAPI): void {
	pi.on("before_provider_request", (event) => {
		if (typeof event.payload !== "object" || event.payload === null) return undefined;
		return { ...(event.payload as Record<string, unknown>), thinking: { type: "disabled" } };
	});
}
