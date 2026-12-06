/**
 * `/glm apply` writes the recommended settings into `settings.json` of the
 * agent directory: a deep merge of the recommended keys over the file, every
 * other key untouched, in pi's own two-space layout. pi reads the file on
 * `/reload`; nothing watches it.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SETTINGS_FILE_NAME = "settings.json";

export type Tree = Record<string, unknown>;

export function isTree(value: unknown): value is Tree {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Dotted paths at which `recommended` differs from `current`; only the keys `recommended` names are looked at. */
export function diffKeys(current: unknown, recommended: unknown, prefix = ""): string[] {
	if (isTree(recommended) && isTree(current)) {
		return Object.entries(recommended).flatMap(([key, value]) => diffKeys(current[key], value, prefix ? `${prefix}.${key}` : key));
	}
	return JSON.stringify(current) === JSON.stringify(recommended) ? [] : [prefix];
}

/** Whether `current` already holds any of `recommended`'s own top-level keys, aside from the ones named in `ignore`. */
export function hasAnyKey(current: Tree, recommended: Tree, ignore: readonly string[] = []): boolean {
	return Object.keys(recommended).some((key) => !ignore.includes(key) && Object.prototype.hasOwnProperty.call(current, key));
}

/** `recommended` over `current`: objects key by key, everything else replaced. */
export function mergeSettings(current: Tree, recommended: Tree): Tree {
	const merged: Tree = { ...current };
	for (const [key, value] of Object.entries(recommended)) {
		const existing = current[key];
		merged[key] = isTree(existing) && isTree(value) ? mergeSettings(existing, value) : value;
	}
	return merged;
}

/** The file's contents; undefined when missing, an error when unparsable (so nothing overwrites it). */
export function readSettingsFile(agentDir: string): Tree | undefined {
	let raw: string;
	try {
		raw = readFileSync(join(agentDir, SETTINGS_FILE_NAME), "utf8");
	} catch {
		return undefined;
	}
	const parsed: unknown = JSON.parse(raw);
	if (!isTree(parsed)) throw new Error(`${SETTINGS_FILE_NAME} is not an object`);
	return parsed;
}

export interface PersistResult {
	path: string;
	/** Dotted keys the write added or changed; empty when the file already matched. */
	changed: string[];
}

export function persistRecommended(agentDir: string, recommended: Tree): PersistResult {
	const path = join(agentDir, SETTINGS_FILE_NAME);
	const current = readSettingsFile(agentDir) ?? {};
	const changed = diffKeys(current, recommended);
	if (changed.length === 0) return { path, changed };
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(mergeSettings(current, recommended), null, 2)}\n`);
	renameSync(tmp, path);
	return { path, changed };
}
