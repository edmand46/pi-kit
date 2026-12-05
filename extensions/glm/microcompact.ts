/**
 * Microcompact. pi compacts the whole history once the context reaches its
 * threshold; ZCode first clears the content of old tool results so the run can
 * continue with the recent work intact. glm does the latter at `turn_end`:
 * when context pressure reaches `pressureRatio` of pi's compaction threshold,
 * tool results older than the last `keepGroups` assistant tool-call rounds are
 * replaced in the session tree with a short placeholder, as `context_edit`
 * drafts — the same append-only mechanism pi uses for its own context edits, so
 * branching and exports stay consistent.
 *
 * Only text results of listed tools are touched. MCP tools, image results and
 * results that are already cleared are left alone.
 */
import { estimateTokens, type SessionProjection } from "@earendil-works/pi-coding-agent";
import type { ContextEditEntryDraft } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { GlmConfig } from "./config.ts";
import type { MicrocompactRecord } from "./state.ts";

export const CLEARED_TEXT = "[Old tool result content cleared]";
export const MICROCOMPACT_CUSTOM_TYPE = "glm.microcompact";

export interface MicrocompactPlan {
	edits: ContextEditEntryDraft[];
	/** Present when edits were made. */
	record?: MicrocompactRecord;
	/** Why nothing was done. */
	skipped?: "disabled" | "no_pressure" | "nothing_to_clear" | "too_little_saved";
}

export function clearedReplacement(): ContextEditEntryDraft["replacement"] {
	return { content: [{ type: "text", text: CLEARED_TEXT }] };
}

export function isClearable(message: AgentMessage, compactableTools: readonly string[]): message is AgentMessage & { role: "toolResult"; content: Array<{ type: "text"; text: string }> } {
	if (message.role !== "toolResult") return false;
	if (!compactableTools.includes(message.toolName)) return false;
	if (message.content.length === 0) return false;
	if (message.content.some((part) => part.type !== "text" || part.text === CLEARED_TEXT)) return false;
	return true;
}

/** Tool results grouped by the assistant tool-call round they answer; the last groups are the freshest. */
function toolResultGroups(projection: SessionProjection): Array<Array<{ entryId: string; message: AgentMessage }>> {
	const groups: Array<Array<{ entryId: string; message: AgentMessage }>> = [];
	for (const projected of projection.entries) {
		for (const message of projected.messages) {
			if (message.role === "assistant") groups.push([]);
			if (message.role === "toolResult") {
				if (groups.length === 0) groups.push([]);
				groups[groups.length - 1].push({ entryId: projected.sourceEntry.id, message });
			}
		}
	}
	return groups.filter((group) => group.length > 0);
}

export function planMicrocompact(projection: SessionProjection, settings: GlmConfig["microcompact"], pressure: number | undefined, now = Date.now()): MicrocompactPlan {
	if (!settings.enabled) return { edits: [], skipped: "disabled" };
	if (pressure === undefined || pressure < settings.pressureRatio) return { edits: [], skipped: "no_pressure" };
	const groups = toolResultGroups(projection);
	const candidates = groups.slice(0, Math.max(0, groups.length - settings.keepGroups)).flat().filter(({ message }) => isClearable(message, settings.compactableTools));
	if (candidates.length === 0) return { edits: [], skipped: "nothing_to_clear" };
	const placeholder = estimateTokens({ role: "toolResult", toolCallId: "", toolName: "", content: [{ type: "text", text: CLEARED_TEXT }], isError: false, timestamp: 0 } as AgentMessage);
	const tokensSaved = candidates.reduce((sum, { message }) => sum + Math.max(0, estimateTokens(message) - placeholder), 0);
	if (tokensSaved < settings.minSavingsTokens) return { edits: [], skipped: "too_little_saved" };
	return {
		edits: candidates.map(({ entryId }) => ({ type: "context_edit", targetId: entryId, replacement: clearedReplacement() })),
		record: { at: now, pressure, clearedResults: candidates.length, tokensSaved },
	};
}

/** Dim transcript line, in the style of idle-compact's entry. */
export function formatMicrocompact(record: MicrocompactRecord): string {
	const percent = `${Math.round(record.pressure * 100)}%`;
	const tokens = record.tokensSaved >= 1000 ? `~${Math.round(record.tokensSaved / 1000)}k` : `~${record.tokensSaved}`;
	return `glm microcompact · pressure ${percent} · cleared ${record.clearedResults} ${record.clearedResults === 1 ? "result" : "results"} · ${tokens} tokens`;
}
