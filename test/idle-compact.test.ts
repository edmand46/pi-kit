/**
 * idle-compact: after a quiet spell it compacts a large session, and only when
 * pi would find history to summarize — judged by the keep-recent tokens of the
 * current model, override included, not by the global value alone.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMockSession, echoTool } from "./helpers/session.ts";
import { startMockZai } from "./helpers/mock-zai-server.ts";

const IDLE_COMPACT_EXTENSION = fileURLToPath(new URL("../extensions/idle-compact.ts", import.meta.url));
const BIG = "x".repeat(5_000);

test("integration: an idle TUI session compacts once the model's keep-recent leaves history to summarize; a larger override leaves it alone", async () => {
	const steps = () => [
		{ toolCalls: [{ name: "echo", arguments: { text: BIG } }] },
		{ text: "done", usage: { promptTokens: 15_000, completionTokens: 5 } },
		{ text: "SUMMARY" },
	];
	const base = { tools: [echoTool()], model: { contextWindow: 40_000, maxTokens: 30_000 }, settings: { compaction: { enabled: true, keepRecentTokens: 200 } } };
	// 0.001 minutes: the timer fires after 60 ms.
	const idleConfig = { idleMinutes: 0.001, minTokens: 1000 };

	const roomy = await startMockZai(steps());
	const kept = await createMockSession({ server: roomy, ...base, settings: { ...base.settings, compaction: { ...base.settings.compaction, modelOverrides: { "zai/glm-5.4": { keepRecentTokens: 20_000 } } } }, extensionPaths: [IDLE_COMPACT_EXTENSION] });
	writeFileSync(join(kept.agentDir, "idle-compact.json"), JSON.stringify(idleConfig));
	try {
		await kept.session.bindExtensions({ mode: "tui" });
		await kept.run("echo something");
		await new Promise((resolve) => setTimeout(resolve, 250));
		assert.equal(roomy.requests.length, 2, "the model keeps 20k verbatim: ~1.5k of history is nothing to summarize");
		assert.equal(kept.session.sessionManager.getEntries().some((e) => e.type === "compaction"), false);
	} finally {
		kept.dispose();
		await roomy.close();
	}

	const tight = await startMockZai(steps());
	const compacted = await createMockSession({ server: tight, ...base, extensionPaths: [IDLE_COMPACT_EXTENSION] });
	writeFileSync(join(compacted.agentDir, "idle-compact.json"), JSON.stringify(idleConfig));
	try {
		await compacted.session.bindExtensions({ mode: "tui" });
		await compacted.run("echo something");
		await compactedAfterIdle(compacted);
		assert.ok(tight.requests.length >= 3, `the summary request went out (${tight.requests.length} requests)`);
		const record = compacted.session.sessionManager.getEntries().find((e) => e.type === "custom" && e.customType === "idle-compact") as { data?: { tokensBefore: number } } | undefined;
		assert.equal(record?.data?.tokensBefore, 15_005, "the transcript entry records the size before");
	} finally {
		compacted.dispose();
		await tight.close();
	}
});

async function compactedAfterIdle(mock: { session: { sessionManager: { getEntries(): Array<{ type: string }> }; waitForIdle(): Promise<void> } }): Promise<void> {
	for (let i = 0; i < 150; i++) {
		await mock.session.waitForIdle();
		if (mock.session.sessionManager.getEntries().some((e) => e.type === "compaction")) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
