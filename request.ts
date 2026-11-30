/**
 * Building one side-question request, and reading one answer back out.
 *
 * Two ways in. The first rewrites the snapshot of the main loop's last request
 * body: append the earlier exchanges and the new question wherever that API
 * keeps the conversation, then hand the result to the provider through
 * `onPayload`. That is what keeps the prefix byte-identical and the cache warm.
 * The second, used when there is no usable snapshot, rebuilds the context from
 * the session transcript and accepts a cache miss.
 *
 * The tool schemas stay in the request in both paths. Dropping them would save
 * tokens and lose the cache: tools sit in the prefix, so a request without them
 * shares no prefix with the main loop. The side question cannot call them
 * anyway — `maxTurns` is effectively one here, because nothing feeds a tool
 * result back, and a `toolCall` that comes back is reported rather than run.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import type {
	AssistantMessage,
	Context,
	ImageContent,
	Message,
	Model,
	ProviderHeaders,
	SimpleStreamOptions,
	TextContent,
	Tool,
} from "@earendil-works/pi-ai";
import type { Exchange } from "./history.ts";
import {
	CUT_OFF_TAIL,
	FABRICATED_TOOL_CALL,
	NO_TOOLS_NOTICE,
	replayAssistant,
	wrapQuestion,
} from "./prompt.ts";
import { getSnapshot, markOwnPayload, type SnapshotMiss } from "./snapshot.ts";

export interface SideResult {
	/** The answer as it should be shown, including any appended notice. */
	response: string;
	/** True when the text is the extension's own explanation, not a model answer. Not stored. */
	synthetic: boolean;
	aborted: boolean;
	fallbackNotice?: string;
	/**
	 * Kept for verification — a warm second question reads, a cold one writes.
	 * Not shown. `input` is the uncached part, and the only sign of a miss on
	 * providers that never report a cache write.
	 */
	usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	stopReason?: string;
	/** How the request was built. Unset when none was. */
	trace?: SideTrace;
}

/** Why a side question was rebuilt from the transcript instead of sent on the snapshot. */
export type RebuildReason = SnapshotMiss | BodyMiss;

/** How one side question was built, for the debug log. */
export interface SideTrace {
	provider: string;
	modelId: string;
	api: string;
	path: "snapshot" | "rebuild";
	/** Unset on the snapshot path. */
	reason?: RebuildReason;
	/** Set whenever a snapshot existed for this session and model, used or not. */
	snapshotAgeMs?: number;
	/** The last main request could not be kept; the snapshot, if used, is older than it. */
	captureError?: string;
	/** Earlier exchanges replayed ahead of the question. */
	historyTurns: number;
	transport?: string;
}

/** Whether a result is worth replaying into the next side question. */
export function shouldRemember(result: SideResult): boolean {
	return !result.aborted && !result.synthetic && result.response.trim().length > 0;
}

// ---------- Reading the answer ----------

/**
 * Turn the final assistant message into what the panel shows.
 *
 * A real `toolCall` and a tool call drawn in prose are two different failures
 * and get two different treatments. The protocol block is replaced outright:
 * there is no answer in it and nothing to show. The prose is shown as written,
 * because the answer may be in there, with a line saying none of it ran.
 */
export function extractResult(message: AssistantMessage): SideResult {
	const usage = message.usage
		? {
				input: message.usage.input,
				output: message.usage.output,
				cacheRead: message.usage.cacheRead,
				cacheWrite: message.usage.cacheWrite,
			}
		: undefined;
	const meta = { usage, stopReason: message.stopReason };
	// `responseModel` is the model the provider says answered. Some adapters set
	// it only when that differs from the request; pi-messages providers always
	// report it, so it can be the model that was asked for.
	const fallbackNotice =
		message.responseModel && message.responseModel !== message.model
			? `Answered by ${message.responseModel} instead of ${message.model}.`
			: undefined;

	if (message.stopReason === "aborted") {
		return { response: "", synthetic: false, aborted: true, ...meta };
	}

	const text = message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n\n")
		.trim();

	if (text) {
		// The notice is stored with the answer, so the replay rewrite finds it
		// next time by the same test that produced it.
		if (FABRICATED_TOOL_CALL.test(text)) {
			return { response: `${text}\n\n${NO_TOOLS_NOTICE}`, synthetic: false, aborted: false, fallbackNotice, ...meta };
		}
		if (message.stopReason === "length") {
			return { response: `${text}\n\n${CUT_OFF_TAIL}`, synthetic: false, aborted: false, fallbackNotice, ...meta };
		}
		return { response: text, synthetic: false, aborted: false, fallbackNotice, ...meta };
	}

	const toolCall = message.content.find((block) => block.type === "toolCall");
	if (toolCall) {
		return {
			response: `(The model tried to call ${toolCall.name} instead of answering directly. Try rephrasing or ask in the main conversation.)`,
			synthetic: true,
			aborted: false,
			...meta,
		};
	}

	if (message.stopReason === "error" || message.errorMessage) {
		return {
			response: `(API error: ${message.errorMessage ?? "unknown error"})`,
			synthetic: true,
			aborted: false,
			...meta,
		};
	}

	return { response: "No response received", synthetic: true, aborted: false, ...meta };
}

// ---------- Building the request ----------

/** One replayed exchange, as a user/assistant pair. */
export interface ReplayTurn {
	question: string;
	answer: string;
}

/**
 * The earlier exchanges, rewritten for replay.
 *
 * They go after the shared prefix, never inside it, so the prefix bytes the
 * main loop sent stay exactly where they were. Earlier side questions can see
 * each other; none of them can see what the main loop did after this snapshot
 * was taken.
 */
export function historyTurns(history: readonly Exchange[]): ReplayTurn[] {
	const turns: ReplayTurn[] = [];
	for (const exchange of history) {
		const question = exchange.question.trim();
		const answer = replayAssistant(exchange).trim();
		// An empty block is rejected by the Anthropic API and carries nothing.
		if (!question || !answer) continue;
		turns.push({ question, answer });
	}
	return turns;
}

/** A provider body this extension knows how to append role/content messages to. */
export interface MessagesBody {
	messages: unknown[];
	[key: string]: unknown;
}

/**
 * Whether a captured body has a model id and a `messages` array beside it.
 *
 * Which API the body belongs to is settled before this runs, by the model the
 * snapshot was taken under; this only confirms the body has the shape that API
 * sends. A completions request without tools has nothing beside `messages` but
 * the model and its options, its system prompt being one of the messages, so
 * the test cannot ask for a top-level `system` or `tools`.
 */
export function isMessagesBody(payload: unknown): payload is MessagesBody {
	if (!payload || typeof payload !== "object") return false;
	const body = payload as Record<string, unknown>;
	return typeof body.model === "string" && Array.isArray(body.messages);
}

/** An OpenAI Responses body, including its opaque reasoning and tool items. */
export interface ResponsesBody {
	model: string;
	input: unknown[];
	[key: string]: unknown;
}

export function isResponsesBody(payload: unknown): payload is ResponsesBody {
	if (!payload || typeof payload !== "object") return false;
	const body = payload as Record<string, unknown>;
	return typeof body.model === "string" && Array.isArray(body.input);
}

/** Whether a Responses input item is a mid-conversation effort update. */
function isResponsesConfigUpdate(item: unknown): boolean {
	if (!item || typeof item !== "object") return false;
	return (item as { type?: unknown }).type === "configuration_update";
}

/**
 * Append Responses items without reserializing the captured prefix or its options.
 *
 * On `supportsMidConvoEffort` models, the Responses adapter places a trailing
 * `configuration_update` item at the end of `input` directly before the reply
 * to be generated — never before a `user` turn. Any trailing effort update is
 * therefore lifted past the appended side turns and put back at the end so the
 * cached prefix stays byte-identical and the wire order matches the adapter.
 */
export function appendResponsesSideTurns(
	body: ResponsesBody,
	turns: readonly ReplayTurn[],
	question: string,
): ResponsesBody {
	const input = [...body.input];
	const trailingConfig: unknown[] = [];
	while (input.length > 0 && isResponsesConfigUpdate(input[input.length - 1])) {
		trailingConfig.push(input.pop()!);
	}
	const user = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
	for (const turn of turns) {
		input.push(user(turn.question));
		// Stored answers have text, not provider output IDs. Responses accepts
		// this plain assistant input form without inventing an output item ID.
		input.push({ role: "assistant", content: turn.answer });
	}
	input.push(user(wrapQuestion(question)));
	if (trailingConfig.length > 0) {
		trailingConfig.reverse();
		input.push(...trailingConfig);
	}
	return { ...body, input };
}

/** A Google Gemini or Vertex body, as Pi's Google adapters hand it to the SDK. */
export interface GoogleBody {
	model: string;
	contents: unknown[];
	config?: Record<string, unknown>;
	[key: string]: unknown;
}

export function isGoogleBody(payload: unknown): payload is GoogleBody {
	if (!payload || typeof payload !== "object") return false;
	const body = payload as Record<string, unknown>;
	if (body.config !== undefined && (!body.config || typeof body.config !== "object")) return false;
	return typeof body.model === "string" && Array.isArray(body.contents);
}

/**
 * Append Gemini contents, and give the request its own abort signal.
 *
 * The SDK takes the signal from `config.abortSignal`, inside the body. The
 * snapshot was stored without the main loop's, and putting none back would
 * leave the side question impossible to cancel.
 */
export function appendGoogleSideTurns(
	body: GoogleBody,
	turns: readonly ReplayTurn[],
	question: string,
	signal: AbortSignal,
): GoogleBody {
	const contents = [...body.contents];
	for (const turn of turns) {
		contents.push({ role: "user", parts: [{ text: turn.question }] });
		contents.push({ role: "model", parts: [{ text: turn.answer }] });
	}
	contents.push({ role: "user", parts: [{ text: wrapQuestion(question) }] });
	return { ...body, contents, config: { ...body.config, abortSignal: signal } };
}

/** A Bedrock Converse command input. */
export interface BedrockBody {
	modelId: string;
	messages: unknown[];
	[key: string]: unknown;
}

/**
 * Whether a captured body is a Converse command input.
 *
 * Converse also has `messages` and `system`, but each message's content is a
 * list of `{ text }` blocks, and the model id is `modelId`. A `{ role,
 * content: string }` entry is not something Converse accepts.
 */
export function isBedrockBody(payload: unknown): payload is BedrockBody {
	if (!payload || typeof payload !== "object") return false;
	const body = payload as Record<string, unknown>;
	return typeof body.modelId === "string" && Array.isArray(body.messages);
}

/**
 * Append Converse messages without leaving two user turns in a row.
 *
 * A request the main loop sends ends on a user turn: the prompt, or tool
 * results, which the adapter has already folded into a user message. Converse
 * rejects the next message when it is also user. The question text is therefore
 * added as another content block on that message, after the blocks already
 * there, including the cache point. The checkpoint stays where the adapter put
 * it, and the new text sits past it, which is the same arrangement Converse uses
 * to cache a prefix and then ask something about it. Later history then
 * alternates assistant and user as new messages.
 */
export function appendBedrockSideTurns(body: BedrockBody, turns: readonly ReplayTurn[], question: string): BedrockBody {
	const messages = [...body.messages];
	const pieces: { role: "user" | "assistant"; text: string }[] = [];
	for (const turn of turns) {
		pieces.push({ role: "user", text: turn.question });
		pieces.push({ role: "assistant", text: turn.answer });
	}
	pieces.push({ role: "user", text: wrapQuestion(question) });

	const last = messages[messages.length - 1];
	let start = 0;
	if (isConverseUserMessage(last) && pieces[0]?.role === "user") {
		messages[messages.length - 1] = { ...last, content: [...last.content, { text: pieces[0].text }] };
		start = 1;
	}
	for (const piece of pieces.slice(start)) {
		messages.push({ role: piece.role, content: [{ text: piece.text }] });
	}
	return { ...body, messages };
}

function isConverseUserMessage(message: unknown): message is { role: "user"; content: unknown[] } {
	if (!message || typeof message !== "object") return false;
	const record = message as { role?: unknown; content?: unknown };
	return record.role === "user" && Array.isArray(record.content);
}

/** A pi-messages body: Pi's own context, sent as it is, with the request options beside it. */
export interface PiMessagesBody {
	model: string;
	context: { messages: unknown[]; [key: string]: unknown };
	[key: string]: unknown;
}

export function isPiMessagesBody(payload: unknown): payload is PiMessagesBody {
	if (!payload || typeof payload !== "object") return false;
	const body = payload as Record<string, unknown>;
	const context = body.context as Record<string, unknown> | undefined;
	return typeof body.model === "string" && !!context && typeof context === "object" && Array.isArray(context.messages);
}

/**
 * Append Pi messages to the captured context.
 *
 * The server converts this context for whichever provider sits behind it, so
 * the appended turns are Pi messages, exactly as the rebuild path would add
 * them. `options`, which carries the session id, is left as the main loop sent
 * it.
 */
export function appendPiMessagesSideTurns(
	body: PiMessagesBody,
	turns: readonly ReplayTurn[],
	question: string,
	model: Model<any>,
): PiMessagesBody {
	const messages = [...body.context.messages, ...replayMessages(turns, question, model)];
	return { ...body, context: { ...body.context, messages } };
}

/** Why a captured body cannot be extended. */
export type BodyMiss = "api-unsupported" | "body-shape" | "ends-with-system";

/**
 * The captured body with the side turns appended, or the reason it cannot be
 * reused and the context has to be rebuilt.
 *
 * The API decides where the conversation lives, not the field names: Bedrock
 * also has `messages` and `system`, with entries of another shape. An API not
 * listed here, such as one an extension registered, is rebuilt.
 */
export function extendCapturedBody(
	api: string,
	payload: unknown,
	turns: readonly ReplayTurn[],
	question: string,
	model: Model<any>,
	signal: AbortSignal,
): { body: unknown } | { miss: BodyMiss } {
	switch (api) {
		case "anthropic-messages": {
			if (!isMessagesBody(payload)) return { miss: "body-shape" };
			if (endsWithSystemMessage(payload)) return { miss: "ends-with-system" };
			const body = structuredClone(payload);
			const trailingEffort: unknown[] = [];
			while (body.messages.length > 0 && isAnthropicEffortMarker(body.messages[body.messages.length - 1])) {
				trailingEffort.push(body.messages.pop()!);
			}
			const extended = appendSideTurns(body, turns, question);
			if (trailingEffort.length > 0) {
				trailingEffort.reverse();
				extended.messages.push(...trailingEffort);
			}
			return { body: extended };
		}
		case "openai-completions":
		case "mistral-conversations":
			if (!isMessagesBody(payload)) return { miss: "body-shape" };
			return { body: appendSideTurns(structuredClone(payload), turns, question) };
		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses":
			if (!isResponsesBody(payload)) return { miss: "body-shape" };
			return { body: appendResponsesSideTurns(structuredClone(payload), turns, question) };
		case "google-generative-ai":
		case "google-vertex":
			if (!isGoogleBody(payload)) return { miss: "body-shape" };
			return { body: appendGoogleSideTurns(structuredClone(payload), turns, question, signal) };
		case "bedrock-converse-stream":
			if (!isBedrockBody(payload)) return { miss: "body-shape" };
			return { body: appendBedrockSideTurns(structuredClone(payload), turns, question) };
		case "pi-messages":
			if (!isPiMessagesBody(payload)) return { miss: "body-shape" };
			return { body: appendPiMessagesSideTurns(structuredClone(payload), turns, question, model) };
		default:
			return { miss: "api-unsupported" };
	}
}

/**
 * Whether a message is an Anthropic mid-conversation effort marker rather than
 * a flushed prompt or tool update.
 *
 * On `supportsMidConvoEffort` models, `insertThinkingLevelMessages` appends
 * `{ role: "system", content: [], output_config: { effort } }` at the very end
 * of `params.messages`, after the `cache_control` breakpoint on the real tail.
 */
function isAnthropicEffortMarker(message: unknown): boolean {
	if (!message || typeof message !== "object") return false;
	const record = message as { role?: unknown; content?: unknown; output_config?: unknown };
	return (
		record.role === "system" &&
		Array.isArray(record.content) &&
		record.content.length === 0 &&
		record.output_config !== null &&
		typeof record.output_config === "object"
	);
}

/**
 * Whether a captured body ends on a flushed mid-conversation system update.
 *
 * Claude models that declare `supportsMidConvoSystemMessages` hold a prompt or
 * tool update back until the next assistant message — or, when none follows,
 * flush it at the end of `messages` with the cache breakpoint on it. On
 * `supportsMidConvoEffort` models an empty effort marker
 * (`{ role: "system", content: [], output_config }`) may sit past that real
 * tail; those markers are skipped so a normal conversation is still reused,
 * while a real system update sitting right before an effort marker is still
 * caught.
 *
 * Appending a user message after a real flushed system update is a shape the
 * adapter itself never emits: it takes care to place a system message before an
 * assistant turn or last, never directly before a user turn. Rather than
 * fabricate an assistant turn to make room, such a body is left alone and the
 * question goes through the rebuild path, which lands the appended messages
 * ahead of that flush and comes out legal. The cost is one uncached side
 * question, until the main loop's next request replaces the snapshot.
 */
export function endsWithSystemMessage(body: MessagesBody): boolean {
	for (let i = body.messages.length - 1; i >= 0; i--) {
		const message = body.messages[i];
		if (isAnthropicEffortMarker(message)) continue;
		if (!message || typeof message !== "object") return false;
		return (message as { role?: unknown }).role === "system";
	}
	return false;
}

/**
 * Append the replayed exchanges and the wrapped question to a captured body.
 *
 * Nothing else is touched: not `model`, `system`, `tools`, `thinking`,
 * `max_tokens`, or `metadata`. Shrinking the output cap or the thinking budget
 * would change the prefix on some models and cost the whole cache.
 *
 * The appended messages carry no `cache_control`, and the breakpoint already
 * sitting on the shared prefix is left where it is. Moving it onto the
 * question would buy nothing and cost a cache write: the read still hits from
 * the prefix, and a one-shot suffix nobody will ever continue from has no
 * business becoming a cache entry of its own.
 */
export function appendSideTurns(body: MessagesBody, turns: readonly ReplayTurn[], question: string): MessagesBody {
	const messages = [...body.messages];
	for (const turn of turns) {
		messages.push({ role: "user", content: turn.question });
		messages.push({ role: "assistant", content: turn.answer });
	}
	messages.push({ role: "user", content: wrapQuestion(question) });
	return { ...body, messages };
}

/**
 * Drop a trailing turn that is not a legal prefix yet.
 *
 * Two shapes qualify: an assistant message still being generated, and an
 * assistant message whose tool calls have not all come back. Both are dropped
 * whole, along with the partial results behind them.
 *
 * No placeholder result is substituted for the missing ones. Claude Code
 * inserts "[Tool result missing due to internal error]" so its fork matches the
 * bytes the main thread would have patched in; pi's main loop never writes such
 * a line, so inserting one here would match nothing and would hand the side
 * question a fabricated tool result to reason from.
 */
export function trimTrailingIncompleteTurn(messages: readonly Message[]): Message[] {
	let index = messages.length - 1;
	while (index >= 0 && messages[index]!.role === "toolResult") index--;

	const last = messages[index];
	if (!last || last.role !== "assistant") return [...messages];

	const answered = new Set<string>();
	for (const message of messages.slice(index + 1)) {
		if (message.role === "toolResult") answered.add(message.toolCallId);
	}
	const unpaired = last.content.some((block) => block.type === "toolCall" && !answered.has(block.id));

	if (last.stopReason === "pending" || unpaired) return messages.slice(0, index);
	return [...messages];
}

function replayMessages(turns: readonly ReplayTurn[], question: string, model: Model<any>): Message[] {
	const now = Date.now();
	const messages: Message[] = [];
	for (const turn of turns) {
		messages.push({ role: "user", content: [{ type: "text", text: turn.question }], timestamp: now });
		messages.push({
			role: "assistant",
			content: [{ type: "text", text: turn.answer }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: now,
		});
	}
	messages.push({ role: "user", content: [{ type: "text", text: wrapQuestion(question) }], timestamp: now });
	return messages;
}

const BLOCKED_IMAGE_TEXT = "Image reading is disabled.";

/**
 * Mirror pi's `images.blockImages` defense-in-depth filter from `sdk.ts`:
 * replace `image` blocks on user and toolResult messages with the placeholder
 * text and collapse consecutive placeholders into one.
 */
function stripBlockedImages(messages: readonly Message[]): Message[] {
	return messages.map((msg) => {
		if (msg.role !== "user" && msg.role !== "toolResult") return msg;
		if (!Array.isArray(msg.content) || !msg.content.some((block) => block.type === "image")) return msg;
		const filtered = msg.content
			.map((block): TextContent | ImageContent =>
				block.type === "image" ? { type: "text", text: BLOCKED_IMAGE_TEXT } : block,
			)
			.filter((block, index, array) => {
				const prev = array[index - 1];
				return !(
					block.type === "text" &&
					block.text === BLOCKED_IMAGE_TEXT &&
					prev?.type === "text" &&
					prev.text === BLOCKED_IMAGE_TEXT
				);
			});
		return { ...msg, content: filtered };
	});
}

/**
 * The session transcript as the main loop would send it now.
 *
 * This reads pi's own projection instead of converting the context entries one
 * by one. A `context_edit` entry omits or replaces an earlier message in model
 * context while its raw text stays in the session: length recovery writes them,
 * and so can extensions at a turn boundary. Converted entry by entry, the edit
 * contributes nothing and the original message goes out as it was. The
 * projection applies the edits and also resolves compaction and branch
 * summaries, so there is no compaction boundary left to cut at.
 *
 * The peer range is open, and a pi without the projection also has no context
 * edits, so there the entries are still converted directly.
 */
export function sessionTranscript(
	sessionManager: ExtensionCommandContext["sessionManager"],
	options: { blockImages?: boolean } = {},
): Message[] {
	const messages =
		sessionManager.buildSessionProjection?.().messages ??
		sessionManager.buildContextEntries().flatMap(sessionEntryToContextMessages);
	const converted = convertToLlm(messages);
	const filtered = options.blockImages ? stripBlockedImages(converted) : converted;
	return trimTrailingIncompleteTurn(filtered);
}

/**
 * Rebuild the request from the session transcript.
 *
 * pi records the system prompt and the tool declarations as system messages in
 * the transcript, so when the transcript has them the context is handed over
 * as-is: those are the same bytes the main loop sends, which is better for the
 * cache than re-rendering the prompt. Sessions written by older pi versions
 * have no such message, and only those fall back to the live prompt and the
 * active tool list.
 */
function rebuildContext(
	ctx: ExtensionCommandContext,
	pi: ExtensionAPI,
	turns: readonly ReplayTurn[],
	question: string,
	model: Model<any>,
	blockImages = false,
): Context {
	const transcript = sessionTranscript(ctx.sessionManager, { blockImages });
	const messages = [...transcript, ...replayMessages(turns, question, model)];

	if (transcript[0]?.role === "system") return { messages };

	const schemas = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
	const tools: Tool[] = [];
	for (const name of pi.getActiveTools()) {
		const info = schemas.get(name);
		if (info?.parameters) tools.push({ name: info.name, description: info.description, parameters: info.parameters });
	}
	return { systemPrompt: ctx.getSystemPrompt(), messages, tools };
}

/** The smallest valid PNG, for a placeholder that only has to contain an image. */
const PLACEHOLDER_IMAGE =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** Image part types in the bodies Pi sends: Anthropic, Chat Completions, Responses. */
const IMAGE_PART_TYPES = new Set(["image", "image_url", "input_image"]);

/** Wire shapes of a tool result: Anthropic block, Chat Completions message, Responses item. */
const TOOL_RESULT_TYPES = new Set(["tool_result", "function_call_output", "custom_tool_call_output"]);

/** Wire shapes of non-user mid-conversation updates in Responses. */
const AGENT_UPDATE_TYPES = new Set(["additional_tools", "tool_search_output"]);

export function bodyHasImages(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(bodyHasImages);
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	if (typeof record.type === "string" && IMAGE_PART_TYPES.has(record.type)) return true;
	return Object.values(record).some(bodyHasImages);
}

function isToolResultShape(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	if (record.role === "tool" || record.role === "toolResult") return true;
	if (typeof record.type === "string" && TOOL_RESULT_TYPES.has(record.type)) return true;
	return "toolResult" in record;
}

function isToolResultItem(item: Record<string, unknown>): boolean {
	if (isToolResultShape(item)) return true;
	return Array.isArray(item.content) && item.content.some(isToolResultShape);
}

/**
 * The last real conversation item of a captured wire body, skipping trailing
 * effort/configuration markers (`configuration_update` in Responses and empty
 * `{ role: "system", content: [], output_config }` markers in Anthropic).
 */
function lastConversationItem(payload: unknown): Record<string, unknown> | undefined {
	if (!payload || typeof payload !== "object") return undefined;
	const body = payload as Record<string, unknown>;
	const list = Array.isArray(body.input) ? body.input : Array.isArray(body.messages) ? body.messages : undefined;
	if (!list) return undefined;
	for (let i = list.length - 1; i >= 0; i--) {
		const item = list[i];
		if (isResponsesConfigUpdate(item) || isAnthropicEffortMarker(item)) continue;
		return item && typeof item === "object" ? (item as Record<string, unknown>) : undefined;
	}
	return undefined;
}

/**
 * Whether the captured request ends on a tool result (ignoring trailing
 * effort/configuration markers).
 *
 * The wire form of a tool result is not always role `tool`: Anthropic puts
 * `tool_result` blocks inside a user message, Chat Completions uses role
 * `tool`, and Responses uses `function_call_output` / `custom_tool_call_output`.
 */
export function bodyEndsOnToolResult(payload: unknown): boolean {
	const last = lastConversationItem(payload);
	return last !== undefined && isToolResultItem(last);
}

/**
 * Whether GitHub Copilot classifies the captured request as `X-Initiator: agent`.
 *
 * Copilot decides `X-Initiator` from the last message of the normalized context
 * before `onPayload` replaces the body, returning `"agent"` whenever that
 * message's role is not `"user"`. On the wire that covers tool results as well
 * as mid-conversation `system` / `developer` / `additional_tools` /
 * `tool_search_output` updates and assistant turns, any of which may be
 * followed by trailing effort metadata (`configuration_update` on Responses or
 * an empty effort marker on Anthropic).
 */
export function bodyIsAgentInitiated(payload: unknown): boolean {
	const last = lastConversationItem(payload);
	if (!last) return false;
	if (isToolResultItem(last)) return true;
	if (last.role === "system" || last.role === "developer" || last.role === "assistant") return true;
	return typeof last.type === "string" && AGENT_UPDATE_TYPES.has(last.type);
}

export interface PlaceholderOptions {
	/** Copilot refuses an image body that lacks `Copilot-Vision-Request`. */
	withImage?: boolean;
	/** Copilot's `X-Initiator` is `agent` when the last message is not a user turn. */
	agentInitiated?: boolean;
}

/**
 * A throwaway context for the snapshot path: `onPayload` discards the body
 * built from it.
 *
 * The body goes, but not everything the adapter worked out from this context
 * goes with it. GitHub Copilot's adapters set `Copilot-Vision-Request` from
 * whether the context has an image, and `X-Initiator` from the last message's
 * role, both before `onPayload` swaps the body. The placeholder has to produce
 * the same two answers the main request's context did.
 */
export function placeholderContext(question: string, options: PlaceholderOptions = {}): Context {
	const timestamp = Date.now();
	const content: (TextContent | ImageContent)[] = [{ type: "text", text: question }];
	if (options.withImage) content.push({ type: "image", data: PLACEHOLDER_IMAGE, mimeType: "image/png" });
	const messages: Message[] = [{ role: "user", content, timestamp }];
	if (options.agentInitiated) {
		messages.push({
			role: "toolResult",
			toolCallId: "btw",
			toolName: "btw",
			content: [{ type: "text", text: " " }],
			isError: false,
			timestamp,
		});
	}
	return { messages };
}

/**
 * Headers for the side question: the main request's, under the credentials
 * resolved now.
 *
 * The side question calls `modelRegistry.streamSimple` directly rather than
 * going through the main loop's request wrapper, so `before_provider_headers`
 * handlers (and, on older pi versions, wrapper-added routing or attribution
 * headers) do not run for it. Replaying what `before_provider_headers` saw on
 * the captured request carries those headers across, while any header the
 * provider's auth supplies this time wins over the copy, compared without
 * regard to case, so a token refreshed since then is not sent stale.
 */
export function replayHeaders(captured: ProviderHeaders, fresh: ProviderHeaders): ProviderHeaders {
	const freshNames = new Set(Object.keys(fresh).map((name) => name.toLowerCase()));
	const merged: ProviderHeaders = {};
	for (const [name, value] of Object.entries(captured)) {
		if (!freshNames.has(name.toLowerCase())) merged[name] = value;
	}
	return { ...merged, ...fresh };
}

/**
 * The transport for a side question.
 *
 * Only the Codex adapter reads it. On `auto` that adapter reuses the session's
 * WebSocket and, when the new input does not continue the last response,
 * drops the connection's continuation state and stores the side question's in
 * its place. The main loop's next request then has to resend everything. SSE
 * leaves that WebSocket alone, and the prompt cache still matches on
 * `prompt_cache_key` and the prefix, which the side question keeps.
 */
export function sideTransport(
	model: Model<any>,
	configured: SimpleStreamOptions["transport"],
): SimpleStreamOptions["transport"] {
	return model.api === "openai-codex-responses" ? "sse" : configured;
}

export interface SideRequestOptions {
	ctx: ExtensionCommandContext;
	pi: ExtensionAPI;
	sessionId: string;
	question: string;
	/** The exchanges as of the moment this question was asked. */
	history: readonly Exchange[];
	signal: AbortSignal;
	/** Called with the full answer text each time it grows. */
	onText: (text: string) => void;
	/**
	 * Called with the body as the adapter is about to send it, and on the
	 * snapshot path the captured body it was built on. Debug logging only:
	 * unset, the rebuild path's body goes out without passing through here.
	 */
	onBody?: (sent: unknown, prefix: unknown) => void;
}

/** The message shown when there is no model to ask. Panel chrome, so Chinese. */
export const NO_MODEL = "（当前没有选中模型，旁问没有发出。）";

export async function runSideQuestion(options: SideRequestOptions): Promise<SideResult> {
	const { ctx, pi, sessionId, question, history, signal, onText, onBody } = options;

	const model = ctx.model;
	if (!model) return { response: NO_MODEL, synthetic: true, aborted: false };

	// Outside the guard, so a request that fails while it is being built still
	// reports how far it got.
	let trace: SideTrace | undefined;
	try {
		const turns = historyTurns(history);
		const lookup = getSnapshot(sessionId, model);
		const snapshot = lookup.snapshot;
		const extended = snapshot && extendCapturedBody(snapshot.api, snapshot.payload, turns, question, model, signal);
		const payload = extended && "body" in extended ? extended.body : undefined;

		trace = {
			provider: model.provider,
			modelId: model.id,
			api: model.api,
			path: payload === undefined ? "rebuild" : "snapshot",
			historyTurns: turns.length,
		};
		const reason = lookup.miss ?? (extended && "miss" in extended ? extended.miss : undefined);
		if (reason !== undefined) trace.reason = reason;
		if (snapshot) trace.snapshotAgeMs = Date.now() - snapshot.capturedAt;
		if (lookup.captureError !== undefined) trace.captureError = lookup.captureError;

		// What the main loop's request wrapper adds from settings. Only the
		// rebuild path's body depends on `images.blockImages` and thinking
		// budgets; on the snapshot path the captured body already reflects them.
		const settings = pi.getSettings?.();

		let context: Context;
		if (snapshot && payload !== undefined) {
			markOwnPayload(payload);
			// Read the captured body, not `payload`: appending the question makes the
			// last turn a user message, which would hide an agent-initiated tail.
			const copilot = model.provider === "github-copilot";
			context = placeholderContext(question, {
				withImage: copilot && bodyHasImages(snapshot.payload),
				agentInitiated: copilot && bodyIsAgentInitiated(snapshot.payload),
			});
		} else {
			context = rebuildContext(ctx, pi, turns, question, model, settings?.images?.blockImages === true);
		}

		// The adapter validates the thinking level while building the body it is
		// about to be handed — including the one `onPayload` throws away — so it
		// has to be a level this model accepts.
		const level = ctx.thinkingLevel ?? pi.getThinkingLevel();

		const transport = sideTransport(model, settings?.transport);
		if (transport !== undefined) trace.transport = transport;
		const capturedHeaders = snapshot?.headers;

		// Returning undefined keeps the body the adapter built, which is what the
		// rebuild path sends.
		const onPayload =
			payload === undefined && !onBody
				? undefined
				: (built: unknown) => {
						try {
							onBody?.(payload ?? built, payload === undefined ? undefined : snapshot?.payload);
						} catch {
							// Logging must not stop the request.
						}
						return payload;
					};

		// Auth failures surface synchronously here on some providers, which is
		// why the request is built inside the same guard that reads it.
		const stream = ctx.modelRegistry.streamSimple(model, context, {
			signal,
			// Adapters also use this for HTTP session routing; preserving the body
			// alone cannot preserve those headers. The rebuild path needs it too.
			sessionId,
			// The session id also keys the provider's continuation state, such as
			// an Anthropic message thread: which reply the next request continues
			// from. A side question is not the next turn of that conversation. Left
			// on, it continues from the main loop's last reply or records its own in
			// that reply's place, and the main loop's next request has to resend
			// everything. A pi without the option ignores it.
			disableContinuation: true,
			...(level === "off" ? {} : { reasoning: level }),
			...(transport === undefined ? {} : { transport }),
			...(settings?.thinkingBudgets === undefined ? {} : { thinkingBudgets: settings.thinkingBudgets }),
			...(capturedHeaders === undefined
				? {}
				: { transformHeaders: (fresh: ProviderHeaders) => replayHeaders(capturedHeaders, fresh) }),
			...(onPayload === undefined ? {} : { onPayload }),
		});

		let text = "";
		for await (const event of stream) {
			if (event.type === "text_delta") {
				text += event.delta;
				onText(text);
			} else if (event.type === "text_end") {
				// `text_end` is authoritative; deltas can have been coalesced.
				text = event.partial.content
					.filter((block): block is { type: "text"; text: string } => block.type === "text")
					.map((block) => block.text)
					.join("\n\n");
				onText(text);
			}
		}
		return { ...extractResult(await stream.result()), trace };
	} catch (error) {
		const traced = trace === undefined ? {} : { trace };
		if (signal.aborted) return { response: "", synthetic: false, aborted: true, ...traced };
		return {
			response: `(API error: ${error instanceof Error ? error.message : String(error)})`,
			synthetic: true,
			aborted: false,
			...traced,
		};
	}
}
