/**
 * A `codemode` script that tries to start an agent: on a real `pi`, with the
 * kit loaded as a package, the script fails and no child is spawned — `subagent`
 * is registered `model-only`, so it is not among the tools a script can call.
 * Needs `pi` on the PATH, like the fresh-install test.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockZai } from "./helpers/mock-zai-server.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

type JsonEvent = { type: string; message?: { role?: string; content?: Array<{ text?: string }>; isError?: boolean } };

test("a codemode script cannot start a subagent: the script fails, and no child talks to the model", { timeout: 120_000 }, async () => {
	const server = await startMockZai([
		{ toolCalls: [{ name: "codemode", arguments: { code: 'return await tools.subagent({ agent: "explorer", task: "What is 2+2? One line." });' } }] },
		{ text: "no agent was started" },
	]);
	const agentDir = mkdtempSync(join(tmpdir(), "pi-model-only-"));
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { zai: { baseUrl: `${server.url}/api/coding/paas/v4` } } }));
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ zai: { type: "api_key", key: "mock-key" } }));
	const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
	delete env.PIKIT_SUBAGENT;
	const out: string[] = [];
	const err: string[] = [];
	const code = await new Promise<number | null>((resolve) => {
		const child = spawn("pi", ["-e", PACKAGE_ROOT, "--mode", "json", "-p", "--no-session", "--no-mcp", "start an explorer from a script"], { env, stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.on("data", (data) => out.push(data.toString()));
		child.stderr.on("data", (data) => err.push(data.toString()));
		child.on("close", resolve);
	});
	try {
		assert.equal(code, 0, err.join("").slice(0, 500));
		const events = out.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as JsonEvent);
		const toolResult = events.find((event) => event.type === "message_end" && event.message?.role === "toolResult")?.message;
		const result = toolResult?.content?.map((part) => part.text ?? "").join("\n") ?? "";
		assert.match(result, /Script failed/, `the script fails instead of starting a child: ${result.slice(0, 300)}`);
		assert.match(result, /tools\.subagent does not exist/, "the sandbox has no such member: a model-only tool is not callable, and ALL_TOOLS does not list it");
		assert.match(result, /No tool calls were made\./, "nothing ran before the failure");
		assert.deepEqual(server.requests.map((r) => r.body.model), ["glm-5.4", "glm-5.4"], "only the main model talked: no child reached the server");
		const answer = events.find((event) => event.type === "message_end" && event.message?.role === "assistant" && event.message.content?.[0]?.text === "no agent was started");
		assert.ok(answer, "the run finishes on the second turn");
	} finally {
		await server.close();
	}
});
