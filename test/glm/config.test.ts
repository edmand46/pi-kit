/**
 * Config: the README example is the default config, so the two cannot drift.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_CONFIG, mergeConfig } from "../../extensions/glm/config.ts";

test("the glm.json example in the README is exactly the default config", () => {
	const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
	const match = readme.match(/<!-- glm\.json defaults -->[\s\S]*?```json\n([\s\S]*?)\n```/);
	assert.ok(match, "glm.json block found");
	assert.deepEqual(JSON.parse(match[1]), DEFAULT_CONFIG);
	assert.deepEqual(mergeConfig(DEFAULT_CONFIG, JSON.parse(match[1])), DEFAULT_CONFIG);
});

test("invalid values fall back field by field", () => {
	const merged = mergeConfig(DEFAULT_CONFIG, {
		providers: "zai",
		baseUrlHosts: [""],
		continue: { maxPerTurn: 0, minRoomTokens: -5, enabled: "yes" },
		microcompact: { pressureRatio: 1.5, keepGroups: 2.7, compactableTools: [1, " read "] },
		doomLoop: { threshold: "3" },
		setup: { persist: "yes" },
	});
	assert.deepEqual(merged.providers, DEFAULT_CONFIG.providers);
	assert.deepEqual(merged.baseUrlHosts, []);
	assert.deepEqual(merged.continue, DEFAULT_CONFIG.continue);
	assert.equal(merged.microcompact.pressureRatio, DEFAULT_CONFIG.microcompact.pressureRatio);
	assert.equal(merged.microcompact.keepGroups, 2);
	assert.deepEqual(merged.microcompact.compactableTools, ["read"]);
	assert.deepEqual(merged.doomLoop, DEFAULT_CONFIG.doomLoop);
	assert.deepEqual(merged.setup, DEFAULT_CONFIG.setup);
	assert.equal(mergeConfig(DEFAULT_CONFIG, { setup: { persist: false } }).setup.persist, false);
});
