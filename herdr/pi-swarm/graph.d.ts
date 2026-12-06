// Types for the graph module, for pi-kit's tests; Herdr ignores this file.
export interface ChildState {
	index: number;
	agent: string;
	task: string;
	taskRow?: number;
	status: "pending" | "running" | "completed" | "failed" | "aborted";
	terminal: string | null;
	model?: string;
	thinking?: string;
	startedAt?: number;
	endedAt?: number;
	calls: number;
	lastCall?: { name: string; summary: string; status: "running" | "ok" | "error"; durationMs?: number };
	lastText?: string;
	finalText?: string;
	error?: string;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; turns: number };
}
export interface PlanTask {
	n: number;
	title: string;
	files: string[];
	agent: string;
	dependsOn: number[];
	acceptance: string;
}
export interface RunState {
	version: number;
	runId: string;
	parentSession: string;
	parentTerminal: string | null;
	mode: "single" | "parallel" | "chain";
	cwd: string;
	startedAt: number;
	endedAt?: number;
	plan?: { path: string; title: string; status: string; tasks: PlanTask[] };
	todos?: { id?: string; text: string; status: string }[];
	children: ChildState[];
}
export type Status = "done" | "running" | "pending" | "ready" | "blocked" | "failed";
export interface GraphNode {
	id: string;
	kind: "task" | "child" | "root";
	n?: number;
	title: string;
	agent: string;
	task?: PlanTask;
	child?: ChildState;
	children: ChildState[];
	status: Status;
}
export interface GraphEdge {
	from: string;
	to: string;
	kind: "dep" | "flow";
	active: boolean;
	settled: boolean;
	waiting: boolean;
}
export interface Graph {
	nodes: GraphNode[];
	edges: GraphEdge[];
}
export interface Layout {
	pos: Map<string, { x: number; y: number }>;
	width: number;
	height: number;
	cardW: number;
	cardH: number;
	vertical: boolean;
	columns: number;
}
export interface Curve {
	x1: number;
	y1: number;
	ax: number;
	ay: number;
	bx: number;
	by: number;
	x2: number;
	y2: number;
	vertical: boolean;
}
export const CARD_W: number;
export const CARD_H: number;
export const PAD: number;
export function elapsed(ms: number, now?: number): string;
export function tokens(n: number): string;
export function childStatus(child: ChildState, now?: number): "running" | "done" | "failed" | "pending";
export function childOn(children: ChildState[], row: number): ChildState | undefined;
export function runStats(run: RunState, now?: number): { working: number; done: number; pending: number; failed: number; calls: number; tokens: number; cost: number };
export function isLive(run: RunState | null | undefined, now?: number): boolean;
export function graphOf(run: RunState): Graph;
export function layout(graph: Graph, options?: { vertical?: boolean; width?: number }): Layout;
export function edgeCurve(edge: GraphEdge, pos: Map<string, { x: number; y: number }>, L: Layout): Curve | null;
export function statusView(status: Status): { color: string; glyph: string; label: string };
export function activityOf(node: GraphNode, now?: number): string;
export function factsOf(node: GraphNode, now?: number): string[];
