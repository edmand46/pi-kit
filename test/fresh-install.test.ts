/**
 * A fresh machine: an agent directory with nothing but a Z.ai key, the kit
 * loaded as a package, no settings.json. The first request goes out on the
 * router's model with the kit's tools switched on, and nothing is written
 * into settings.json: a headless run has nowhere to report the write, so the
 * kit writes only at a TUI start (see autopersist.test.ts). Needs `pi` on the
 * PATH, like the subagent tests.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockZai } from "./helpers/mock-zai-server.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

test("fresh install: pi -e <package> with only an API key → glm-auto routed to the main model, the kit's tools on, a headless run writes no settings", async () => {
	const server = await startMockZai([{ text: "hi there" }]);
	const agentDir = mkdtempSync(join(tmpdir(), "pi-fresh-"));
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { zai: { baseUrl: `${server.url}/api/coding/paas/v4` } } }));
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ zai: { type: "api_key", key: "mock-key" } }));
	const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
	delete env.PIKIT_SUBAGENT;
	const out: string[] = [];
	const err: string[] = [];
	const code = await new Promise<number | null>((resolve) => {
		const child = spawn("pi", ["-e", PACKAGE_ROOT, "--mode", "json", "-p", "--no-session", "--no-mcp", "say hi"], { env, stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.on("data", (data) => out.push(data.toString()));
		child.stderr.on("data", (data) => err.push(data.toString()));
		child.on("close", resolve);
	});
	try {
		assert.equal(code, 0, err.join("").slice(0, 500));
		assert.equal(server.requests.length, 1);
		assert.equal(server.requests[0].body.model, "glm-5.4", "glm-auto selected at start, routed to the main model");
		const declared = server.requests[0].body.tools as Array<{ function: { name: string; description?: string } }>;
		const tools = declared.map((tool) => tool.function.name);
		for (const name of ["read", "bash", "edit", "write", "grep", "find", "ls", "codemode", "subagent"]) assert.ok(tools.includes(name), `${name} declared to the model`);
		const description = (name: string) => declared.find((tool) => tool.function.name === name)?.function.description ?? "";
		assert.match(description("read"), /Codemode:/, "codemode.mode on: a script-callable tool's description says how scripts call it");
		assert.doesNotMatch(description("subagent"), /Codemode:/, "subagent is model-only: no script note, so the model calls it directly");
		assert.equal(existsSync(join(agentDir, "settings.json")), false, "a headless run never writes settings");
		const answer = out.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; message?: { role: string; content?: Array<{ text?: string }> } }).find((event) => event.type === "message_end" && event.message?.role === "assistant");
		assert.equal(answer?.message?.content?.[0]?.text, "hi there");
	} finally {
		await server.close();
	}
});
