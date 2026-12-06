/**
 * Mock of the Z.ai OpenAI-compatible chat-completions endpoint
 * (https://api.z.ai/api/coding/paas/v4/chat/completions), streaming flavour.
 *
 * Records every request body and answers each with the next scripted step as
 * server-sent events: reasoning_content deltas, content deltas, tool_calls
 * deltas, a finish_reason chunk, a usage chunk and `[DONE]`.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface MockToolCall {
	name: string;
	arguments: object | string;
	id?: string;
}

export interface MockUsage {
	promptTokens: number;
	completionTokens: number;
	cachedTokens?: number;
	reasoningTokens?: number;
}

export interface MockStep {
	/** Streamed as `reasoning_content` deltas before anything else. */
	reasoning?: string;
	/** Streamed as `content` deltas. Split into two deltas to exercise streaming. */
	text?: string;
	toolCalls?: MockToolCall[];
	/** Defaults to "tool_calls" when toolCalls are present, otherwise "stop". */
	finishReason?: "stop" | "length" | "tool_calls";
	/** Defaults to a plausible synthetic usage derived from the step. */
	usage?: MockUsage;
	/** Answer with an HTTP error in Z.ai's error envelope instead of a stream. */
	error?: { status?: number; code?: string | number; message: string };
}

export interface RecordedRequest {
	body: Record<string, unknown>;
	authorization: string | undefined;
}

export interface MockZaiServer {
	url: string;
	requests: RecordedRequest[];
	/** Replace the steps that have not been served yet. */
	setSteps(steps: MockStep[]): void;
	close(): Promise<void>;
}

const MODEL = "glm-5.4";
let chunkCounter = 0;

function chunk(delta: Record<string, unknown>, finish: string | null = null): string {
	const id = `chatcmpl-mock-${++chunkCounter}`;
	return `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1700000000, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

function usageChunk(usage: MockUsage): string {
	return `data: ${JSON.stringify({ id: `chatcmpl-mock-${++chunkCounter}`, object: "chat.completion.chunk", created: 1700000000, model: MODEL, choices: [], usage: { prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens, total_tokens: usage.promptTokens + usage.completionTokens, prompt_tokens_details: { cached_tokens: usage.cachedTokens ?? 0 }, completion_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 } } })}\n\n`;
}

function splitInTwo(text: string): [string, string] {
	if (text.length < 2) return [text, ""];
	const mid = Math.ceil(text.length / 2);
	return [text.slice(0, mid), text.slice(mid)];
}

function defaultUsage(step: MockStep): MockUsage {
	const reasoningTokens = Math.ceil((step.reasoning ?? "").length / 4);
	const completionTokens = reasoningTokens + Math.ceil((step.text ?? "").length / 4) + (step.toolCalls?.length ?? 0) * 12;
	return { promptTokens: 1000, completionTokens, cachedTokens: 0, reasoningTokens };
}

function writeStep(res: ServerResponse, step: MockStep): void {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	res.write(chunk({ role: "assistant", content: "" }));
	if (step.reasoning) {
		const [a, b] = splitInTwo(step.reasoning);
		res.write(chunk({ reasoning_content: a }));
		if (b) res.write(chunk({ reasoning_content: b }));
	}
	if (step.text) {
		const [a, b] = splitInTwo(step.text);
		res.write(chunk({ content: a }));
		if (b) res.write(chunk({ content: b }));
	}
	for (const [index, call] of (step.toolCalls ?? []).entries()) {
		const id = call.id ?? `call_${index + 1}`;
		const args = typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments);
		res.write(chunk({ tool_calls: [{ index, id, type: "function", function: { name: call.name, arguments: "" } }] }));
		const [a, b] = splitInTwo(args);
		res.write(chunk({ tool_calls: [{ index, function: { arguments: a } }] }));
		if (b) res.write(chunk({ tool_calls: [{ index, function: { arguments: b } }] }));
	}
	const finish = step.finishReason ?? (step.toolCalls?.length ? "tool_calls" : "stop");
	res.write(chunk({}, finish));
	res.write(usageChunk(step.usage ?? defaultUsage(step)));
	res.write("data: [DONE]\n\n");
	res.end();
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const parts: string[] = [];
		req.setEncoding("utf8");
		req.on("data", (part) => parts.push(part));
		req.on("end", () => resolve(parts.join("")));
		req.on("error", reject);
	});
}

export async function startMockZai(initialSteps: MockStep[] = []): Promise<MockZaiServer> {
	let steps = [...initialSteps];
	const requests: RecordedRequest[] = [];
	const server: Server = createServer(async (req, res) => {
		if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
			res.writeHead(404).end();
			return;
		}
		const raw = await readBody(req);
		requests.push({ body: JSON.parse(raw) as Record<string, unknown>, authorization: req.headers.authorization });
		const step = steps.shift() ?? { text: "done", finishReason: "stop" as const };
		if (step.error) {
			res.writeHead(step.error.status ?? 500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { code: step.error.code ?? "error", message: step.error.message } }));
			return;
		}
		writeStep(res, step);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		setSteps(next: MockStep[]) {
			steps = [...next];
		},
		close() {
			// The OpenAI SDK keeps connections alive; close() alone would wait on them.
			server.closeAllConnections();
			return new Promise((resolve) => server.close(() => resolve()));
		},
	};
}

/** Text of the last message in a recorded chat-completions body, whichever content shape it has. */
export function lastMessageText(body: Record<string, unknown>): string | undefined {
	const messages = body.messages as Array<Record<string, unknown>> | undefined;
	return messageText(messages?.at(-1));
}

export function messageText(message: Record<string, unknown> | undefined): string | undefined {
	if (!message) return undefined;
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return undefined;
	return message.content
		.map((part) => (typeof part?.text === "string" ? part.text : ""))
		.join("");
}

/** All message contents in a recorded body, by role. */
export function messagesOf(body: Record<string, unknown>, role: string): Array<Record<string, unknown>> {
	const messages = body.messages as Array<Record<string, unknown>> | undefined;
	return (messages ?? []).filter((m) => m.role === role);
}
