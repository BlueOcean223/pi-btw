/**
 * The snapshot path for each API Pi ships, through Pi's real adapters.
 *
 * Each test sends one main request, keeps its body the way the
 * `before_provider_request` hook does, then sends one side question and reads
 * what reached the wire. Requests stop at a local boundary: a `fetch` that
 * throws, or a local server for the adapters whose SDK will not take a custom
 * `fetch`. No provider is called.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Context, Model, ModelsSimpleStreamOptions, ProviderHeaders, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { wrapQuestion } from "./prompt.ts";
import { runSideQuestion } from "./request.ts";
import { notePendingHeaders, recordSnapshot, resetSnapshot } from "./snapshot.ts";

const sessionId = "btw-apis";
const QUESTION = "What does that mean?";

interface Wire {
	body: Record<string, any>;
	headers: Headers;
}

/** A local endpoint for SDKs that bring their own HTTP client. Answers every request with a 400. */
let server: ReturnType<typeof Bun.serve>;
const served: Wire[] = [];
beforeAll(() => {
	server = Bun.serve({
		port: 0,
		async fetch(req) {
			served.push({ body: JSON.parse(await req.text()), headers: req.headers });
			return Response.json({ message: "offline test: request captured" }, { status: 400 });
		},
	});
});
afterAll(() => server.stop(true));
afterEach(() => {
	resetSnapshot();
	served.length = 0;
});

function model(api: string, overrides: Partial<Model<any>> = {}): Model<any> {
	return {
		id: "test-model",
		name: "test model",
		api,
		provider: `test-${api}`,
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		contextWindow: 200000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...overrides,
	} as Model<any>;
}

const tool = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function conversation(withTools: boolean): Context {
	return {
		messages: [
			{
				role: "system",
				content: "Answer questions about this project.",
				...(withTools ? { toolsAdded: [tool] } : {}),
				timestamp: 0,
			},
			{ role: "user", content: [{ type: "text", text: "Explain the parser." }], timestamp: 0 },
		] as Context["messages"],
	};
}

/**
 * Drive one main request and one side question for a model.
 *
 * `wire` selects where requests are read from: the harness's own throwing
 * `fetch`, or the local server.
 */
function harness(m: Model<any>, wire: "fetch" | "server", extra: Partial<SimpleStreamOptions> = {}) {
	const fetched: Wire[] = [];
	const sideOptions: SimpleStreamOptions[] = [];
	const payloads: unknown[] = [];
	let transcriptReads = 0;
	const context = conversation(true);
	const send = (target: Model<any>, ctx: Context, options?: SimpleStreamOptions) =>
		streamSimple(target, ctx, {
			...options,
			apiKey: "offline-test-key",
			maxRetries: 0,
			...extra,
			onPayload: async (payload, mm) => {
				const next = await options?.onPayload?.(payload, mm);
				payloads.push(next ?? payload);
				return next;
			},
			...(wire === "fetch"
				? {
						fetch: Object.assign(
							async (_url: string | URL | Request, init?: RequestInit) => {
								// Codex compresses its SSE body; nothing here reads that one.
								const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
								fetched.push({ body, headers: new Headers(init?.headers) });
								throw new Error("offline test: request captured");
							},
							{ preconnect() {} },
						),
					}
				: {}),
		});
	const requests = () => (wire === "fetch" ? fetched : served);
	const ctx = {
		model: m,
		thinkingLevel: "off",
		modelRegistry: {
			// The registry applies `transformHeaders` after resolving auth; the
			// adapter-level `streamSimple` used here does not, so do it as it would.
			streamSimple: (target: Model<any>, c: Context, options?: ModelsSimpleStreamOptions) => {
				sideOptions.push(options!);
				const { transformHeaders, ...rest } = options ?? {};
				const headers = transformHeaders ? (transformHeaders(rest.headers ?? {}) as ProviderHeaders) : rest.headers;
				return send(target, c, { ...rest, ...(headers ? { headers } : {}) });
			},
		},
		sessionManager: {
			buildSessionProjection: () => {
				transcriptReads++;
				return { messages: structuredClone(context.messages) };
			},
		},
	} as unknown as ExtensionCommandContext;
	return {
		sideOptions,
		payloads,
		transcriptReads: () => transcriptReads,
		async main(withTools = true) {
			const main = conversation(withTools);
			context.messages = main.messages;
			await send(m, main, {
				sessionId,
				onPayload: (payload, mm) => {
					recordSnapshot({ sessionId, provider: mm.provider, modelId: mm.id, api: mm.api, payload });
					return undefined;
				},
			}).result();
			return requests().at(-1)!;
		},
		async side(settings: Record<string, unknown> = {}) {
			const before = requests().length;
			await runSideQuestion({
				ctx,
				pi: { getThinkingLevel: () => "off", getSettings: () => settings } as unknown as ExtensionAPI,
				sessionId,
				question: QUESTION,
				history: [],
				signal: new AbortController().signal,
				onText() {},
			});
			expect(requests().length).toBe(before + 1);
			return requests().at(-1)!;
		},
	};
}

describe("Chat Completions", () => {
	test("a request without tools is reused, not rebuilt", async () => {
		const h = harness(model("openai-completions"), "fetch");
		const main = await h.main(false);
		expect(main.body.tools).toBeUndefined();
		const side = await h.side();
		expect(h.transcriptReads()).toBe(0);
		const { messages: mainMessages, ...mainOptions } = main.body;
		const { messages: sideMessages, ...sideOptions } = side.body;
		expect(sideOptions).toEqual(mainOptions);
		expect(sideMessages.slice(0, mainMessages.length)).toEqual(mainMessages);
		expect(sideMessages.slice(mainMessages.length)).toEqual([{ role: "user", content: wrapQuestion(QUESTION) }]);
	});
});

describe("Mistral", () => {
	test("the captured messages are reused", async () => {
		const h = harness(model("mistral-conversations"), "fetch");
		const main = await h.main();
		const side = await h.side();
		expect(h.transcriptReads()).toBe(0);
		expect(side.body.messages.slice(0, main.body.messages.length)).toEqual(main.body.messages);
		expect(side.body.messages.at(-1)).toEqual({ role: "user", content: wrapQuestion(QUESTION) });
	});
});

describe("Google", () => {
	const gemini = () => model("google-generative-ai", { baseUrl: `http://127.0.0.1:${server.port}` });

	test("the captured contents are reused", async () => {
		const h = harness(gemini(), "server");
		const main = await h.main();
		const side = await h.side();
		expect(h.transcriptReads()).toBe(0);
		const { contents: mainContents, ...mainRest } = main.body;
		const { contents: sideContents, ...sideRest } = side.body;
		expect(sideRest).toEqual(mainRest);
		expect(sideContents.slice(0, mainContents.length)).toEqual(mainContents);
		expect(sideContents.slice(mainContents.length)).toEqual([
			{ role: "user", parts: [{ text: wrapQuestion(QUESTION) }] },
		]);
	});

	test("the side question gets its own abort signal, not the main loop's", async () => {
		const h = harness(gemini(), "server");
		await h.main();
		await h.side();
		const sent = h.payloads.at(-1) as { config: { abortSignal: unknown } };
		expect(sent.config.abortSignal).toBe(h.sideOptions.at(-1)!.signal);
	});
});

describe("Bedrock", () => {
	const bedrock = () => model("bedrock-converse-stream", { baseUrl: `http://127.0.0.1:${server.port}` });
	const env = { AWS_BEDROCK_SKIP_AUTH: "1", AWS_BEDROCK_FORCE_HTTP1: "1", AWS_REGION: "us-east-1" };

	test("a question after a user message stays in that message, so roles still alternate", async () => {
		const h = harness(bedrock(), "server", { env });
		const main = await h.main();
		expect(main.body.messages).toBeArray();
		const side = await h.side();
		expect(h.transcriptReads()).toBe(0);
		const { messages: mainMessages, ...mainRest } = main.body;
		const { messages: sideMessages, ...sideRest } = side.body;
		expect(sideRest).toEqual(mainRest);
		expect(sideMessages).toHaveLength(mainMessages.length);
		expect(sideMessages.slice(0, -1)).toEqual(mainMessages.slice(0, -1));
		const mainLast = mainMessages.at(-1);
		const sideLast = sideMessages.at(-1);
		expect(sideLast.role).toBe("user");
		expect(sideLast.content.slice(0, mainLast.content.length)).toEqual(mainLast.content);
		expect(sideLast.content.at(-1)).toEqual({ text: wrapQuestion(QUESTION) });
		for (let i = 1; i < sideMessages.length; i++) {
			expect(sideMessages[i].role).not.toBe(sideMessages[i - 1].role);
		}
	});
});

describe("pi-messages", () => {
	test("the captured context and its options are reused", async () => {
		const h = harness(model("pi-messages"), "fetch");
		const main = await h.main();
		const side = await h.side();
		expect(h.transcriptReads()).toBe(0);
		expect(side.body.options).toEqual(main.body.options);
		expect(side.body.options.sessionId).toBe(sessionId);
		const mainMessages = main.body.context.messages;
		const sideMessages = side.body.context.messages;
		expect(sideMessages.slice(0, mainMessages.length)).toEqual(mainMessages);
		expect(sideMessages.slice(mainMessages.length)).toMatchObject([
			{ role: "user", content: [{ type: "text", text: wrapQuestion(QUESTION) }] },
		]);
	});
});

describe("request options from the main loop's wrapper", () => {
	test("headers the wrapper added to the captured request go out with the side question", async () => {
		const h = harness(model("openai-completions"), "fetch");
		notePendingHeaders({ "x-opencode-session": sessionId, "x-opencode-client": "pi", "X-Extension-Route": "blue" });
		await h.main();
		const side = await h.side();
		expect(side.headers.get("x-opencode-session")).toBe(sessionId);
		expect(side.headers.get("x-opencode-client")).toBe("pi");
		expect(side.headers.get("x-extension-route")).toBe("blue");
	});

	test("a configured transport and thinking budgets are passed on", async () => {
		const h = harness(model("openai-completions"), "fetch");
		await h.main();
		await h.side({ transport: "websocket", thinkingBudgets: { low: 1024 } });
		expect(h.sideOptions.at(-1)).toMatchObject({ transport: "websocket", thinkingBudgets: { low: 1024 } });
	});

	test("a Codex side question uses SSE whatever the setting", async () => {
		const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const token = `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })}.sig`;
		const h = harness(model("openai-codex-responses"), "fetch", { apiKey: token });
		await h.side({ transport: "auto" });
		expect(h.sideOptions.at(-1)?.transport).toBe("sse");
	});
});

describe("GitHub Copilot", () => {
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};

	function afterTools(api: string): Context {
		return {
			messages: [
				{ role: "system", content: "Answer questions about this project.", timestamp: 0 },
				{ role: "user", content: "Read the parser.", timestamp: 0 },
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "parser.ts" } }],
					api,
					provider: "github-copilot",
					model: "test-model",
					usage,
					stopReason: "toolUse",
					timestamp: 0,
				},
				{
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "read",
					content: [{ type: "text", text: "export function parse() {}" }],
					isError: false,
					timestamp: 0,
				},
			],
		};
	}

	/** The header is chosen from the context before `onPayload` replaces the body. */
	test("X-Initiator stays agent when the main request ended on a tool result", async () => {
		for (const api of ["anthropic-messages", "openai-completions", "openai-responses"] as const) {
			resetSnapshot();
			const m = model(api, { provider: "github-copilot" });
			const captured: Headers[] = [];
			const fetch = Object.assign(
				async (_url: string | URL | Request, init?: RequestInit) => {
					captured.push(new Headers(init?.headers));
					throw new Error("offline test: request captured");
				},
				{ preconnect() {} },
			);
			const context = afterTools(api);
			await streamSimple(m, context, {
				apiKey: "offline-test-key",
				maxRetries: 0,
				sessionId,
				fetch,
				onPayload: (payload) => {
					recordSnapshot({ sessionId, provider: m.provider, modelId: m.id, api: m.api, payload });
					return undefined;
				},
			}).result();
			await runSideQuestion({
				ctx: {
					model: m,
					thinkingLevel: "off",
					modelRegistry: {
						streamSimple: (target: Model<any>, c: Context, options?: SimpleStreamOptions) =>
							streamSimple(target, c, { ...options, apiKey: "offline-test-key", maxRetries: 0, fetch }),
					},
					sessionManager: { buildSessionProjection: () => ({ messages: context.messages }) },
				} as unknown as ExtensionCommandContext,
				pi: { getThinkingLevel: () => "off", getSettings: () => ({}) } as unknown as ExtensionAPI,
				sessionId,
				question: QUESTION,
				history: [],
				signal: new AbortController().signal,
				onText() {},
			});
			expect(captured).toHaveLength(2);
			expect(captured[0]!.get("x-initiator")).toBe("agent");
			expect(captured[1]!.get("x-initiator")).toBe("agent");
		}
	});
});

/**
 * Anthropic message threads: pi keeps, per session id, the reply the next
 * request can continue from, and that request then sends only what is new.
 *
 * The side question shares the main loop's session id. These requests are
 * answered, not stopped at the boundary, because the adapter records a thread
 * only from a reply.
 */
describe("Anthropic message threads", () => {
	const anthropic = model("anthropic-messages", { provider: "anthropic", baseUrl: "https://api.anthropic.com" });

	function sse(id: string): string {
		const event = (type: string, data: Record<string, unknown>) =>
			`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
		return [
			event("message_start", {
				message: {
					id,
					type: "message",
					role: "assistant",
					model: anthropic.id,
					content: [],
					stop_reason: null,
					usage: { input_tokens: 1, output_tokens: 0 },
				},
			}),
			event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
			event("content_block_delta", { index: 0, delta: { type: "text_delta", text: `reply ${id}` } }),
			event("content_block_stop", { index: 0 }),
			event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
			event("message_stop", {}),
		].join("");
	}

	/** One session: a main loop that gets replies, and a side question beside it. */
	function session(id: string) {
		const bodies: Record<string, any>[] = [];
		const transcript = conversation(false).messages;
		const fetch = Object.assign(
			async (_url: string | URL | Request, init?: RequestInit) => {
				bodies.push(JSON.parse(String(init?.body)));
				return new Response(sse(`msg_${bodies.length}`), { headers: { "content-type": "text/event-stream" } });
			},
			{ preconnect() {} },
		);
		const send = (context: Context, options?: SimpleStreamOptions) =>
			streamSimple(anthropic, context, { ...options, apiKey: "offline-test-key", maxRetries: 0, fetch });
		return {
			/** Send the transcript as the main loop would, record the reply, and return the body sent. */
			async main(keepSnapshot: boolean) {
				const reply = await send(
					{ messages: structuredClone(transcript) },
					{
						sessionId: id,
						onPayload: (payload, m) => {
							if (keepSnapshot) recordSnapshot({ sessionId: id, provider: m.provider, modelId: m.id, api: m.api, payload });
							return undefined;
						},
					},
				).result();
				expect(reply.stopReason).toBe("stop");
				transcript.push(reply);
				return bodies.at(-1)!;
			},
			user(text: string) {
				transcript.push({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
			},
			async side() {
				const result = await runSideQuestion({
					ctx: {
						model: anthropic,
						thinkingLevel: "off",
						modelRegistry: {
							streamSimple: (_target: Model<any>, context: Context, options?: SimpleStreamOptions) => send(context, options),
						},
						sessionManager: { buildSessionProjection: () => ({ messages: structuredClone(transcript) }) },
					} as unknown as ExtensionCommandContext,
					pi: { getThinkingLevel: () => "off", getSettings: () => ({}) } as unknown as ExtensionAPI,
					sessionId: id,
					question: QUESTION,
					history: [],
					signal: new AbortController().signal,
					onText() {},
				});
				return { result, body: bodies.at(-1)! };
			},
		};
	}

	for (const path of ["snapshot", "rebuild"] as const) {
		test(`a side question on the ${path} path leaves the session's thread to the main loop`, async () => {
			const s = session(`btw-threads-${path}`);
			const first = await s.main(path === "snapshot");
			expect(first.thread).toEqual({ type: "create" });

			const side = await s.side();
			expect(side.result.trace?.path).toBe(path);
			expect(side.result.synthetic).toBe(false);
			// A full request of its own: no thread started, none continued.
			expect(side.body.thread).toBeUndefined();
			expect(side.body.system).toBeDefined();
			expect(JSON.stringify(side.body.messages.at(-1))).toContain(QUESTION);

			// The main loop's next request still continues from its own last reply.
			s.user("And the lexer?");
			const second = await s.main(false);
			expect(second.thread).toEqual({ type: "continue", previous_message_id: "msg_1" });
			expect(second.messages).toHaveLength(1);
		});
	}
});
