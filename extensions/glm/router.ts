/**
 * Router — one selectable model for two GLMs. Registers a virtual model under
 * the provider of `main` (`zai/glm-auto` by default) that picks a physical
 * model for every request:
 *
 *   user          the lane: `low` → flash, `high` → main
 *   continuation  the model that answered last, so the turn keeps its prompt cache
 *   retry         the other model when main ran out of quota, else the same model
 *   direct        the summary model (compaction and branch summaries)
 *
 * The virtual thinking level is the lane: Shift+Tab or `/thinking` switches it
 * without losing the session. pi records the selection and every routed model,
 * so a resume or a `/tree` navigation restores the lane. Under the router the
 * other glm modules stay active: pi routes first, then the request reaches
 * `before_provider_request` with the physical model.
 */
import type { ExtensionAPI, ModelRoute, ModelRouteReason } from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage, Message, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { ROUTER_LANES, type RouterConfig } from "./config.ts";
import type { GlmRuntime } from "./state.ts";

export interface ModelRef {
	provider: string;
	id: string;
}

/** `provider/model-id`; the id may contain slashes. Undefined without both parts. */
export function parseModelRef(ref: string): ModelRef | undefined {
	const slash = ref.indexOf("/");
	return slash > 0 && slash < ref.length - 1 ? { provider: ref.slice(0, slash), id: ref.slice(slash + 1) } : undefined;
}

export function refOf(model: Model<Api>): ModelRef {
	return { provider: model.provider, id: model.id };
}

/** `provider/model-id`: the key pi's settings use. */
export function keyOf(ref: ModelRef): string {
	return `${ref.provider}/${ref.id}`;
}

function sameRef(a: ModelRef, b: ModelRef): boolean {
	return a.provider === b.provider && a.id === b.id;
}

export type FindModel = (ref: ModelRef) => Model<Api> | undefined;

/** What the decision reads from pi's `ModelRouteRequest`. */
export interface RouteInput {
	reason: ModelRouteReason;
	/** The lane. */
	thinkingLevel: ModelThinkingLevel;
	previous?: { model: Model<Api>; thinkingLevel?: ModelThinkingLevel };
	failed?: { model: Model<Api>; thinkingLevel?: ModelThinkingLevel; message: AssistantMessage };
	messages: readonly Message[];
}

/** Tools whose successful result means main has started implementing. */
const EDIT_TOOLS = new Set(["edit", "write"]);

/**
 * Errors that are about this model's allowance, where the other model is likely
 * to answer: quota, rate limits, Z.ai's insufficient balance (1113). Overloads,
 * timeouts and context overloads stay on the same model — pi's own retry and
 * compaction handle those, and a switch would cost the prompt cache.
 */
const QUOTA = /quota|rate.?limit|too many requests|usage limit|insufficient balance|\b(429|1113)\b/i;

export function isQuotaFailure(message: AssistantMessage): boolean {
	const text = message.errorMessage ?? "";
	return text.length > 0 && QUOTA.test(text);
}

/** Whether a tool call since the last user message edited a file successfully. */
export function editedThisTurn(messages: readonly Message[]): boolean {
	const lastUser = messages.findLastIndex((message) => message.role === "user");
	return messages
		.slice(lastUser + 1)
		.some((message) => message.role === "toolResult" && EDIT_TOOLS.has(message.toolName) && !message.isError);
}

/** The physical model and thinking level for one request. Throws when a model is not in the catalog. */
export function chooseRoute(input: RouteInput, router: RouterConfig, find: FindModel): ModelRoute {
	const main = parseModelRef(router.main) ?? { provider: "", id: router.main };
	const flash = parseModelRef(router.flash) ?? { provider: "", id: router.flash };
	const pick = (ref: ModelRef, thinkingLevel: ModelThinkingLevel): ModelRoute => {
		const model = find(ref);
		if (!model) throw new Error(`glm router: ${ref.provider}/${ref.id} is not in the catalog`);
		return { model, thinkingLevel };
	};
	const levelOf = (known?: ModelThinkingLevel): ModelThinkingLevel => known ?? input.thinkingLevel;

	if (input.reason === "direct") {
		return pick(router.summaries === "main" ? main : flash, router.summaryLevel as ModelThinkingLevel);
	}
	if (input.reason === "retry" && input.failed) {
		const { failed } = input;
		const ref = isQuotaFailure(failed.message) ? (sameRef(refOf(failed.model), main) ? flash : main) : refOf(failed.model);
		return pick(ref, levelOf(failed.thinkingLevel));
	}
	if (input.reason === "continuation" && input.previous) {
		const { previous } = input;
		if (router.degradeAfterEdit && sameRef(refOf(previous.model), main) && editedThisTurn(input.messages)) {
			return pick(flash, "high");
		}
		return pick(refOf(previous.model), levelOf(previous.thinkingLevel));
	}
	return input.thinkingLevel === "low" ? pick(flash, "low") : pick(main, input.thinkingLevel);
}

/** Register the virtual model. Reads the router config at request time; the id and provider need a `/reload`. */
export function registerRouter(pi: ExtensionAPI, runtime: GlmRuntime): void {
	const { router } = runtime.config;
	if (!router.enabled) return;
	const main = parseModelRef(router.main);
	if (!main) return;
	pi.registerVirtualModel({
		provider: main.provider,
		id: router.id,
		name: "GLM auto",
		thinkingLevels: [...ROUTER_LANES],
		contextWindow: router.contextWindow,
		maxTokens: router.maxTokens,
		route: (request, ctx) => chooseRoute(request, runtime.config.router, (ref) => ctx.modelRegistry.find(ref.provider, ref.id)),
	});
}
