/** Exercise runSideQuestion through Pi's real Responses adapter, capturing HTTP locally. */
import { afterEach, describe, expect, test } from "bun:test";
import type { Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { wrapQuestion } from "./prompt.ts";
import {
	appendResponsesSideTurns,
	isResponsesBody,
	type ResponsesBody,
	runSideQuestion,
	type SideRequestOptions,
	type SideResult,
} from "./request.ts";
import { recordSnapshot, resetSnapshot } from "./snapshot.ts";

const sessionId = "btw-cache-regression";
const model: Model<"openai-responses"> = {
	id: "gpt-6-astra",
	name: "Responses test model",
	api: "openai-responses",
	provider: "test-responses",
	baseUrl: "http://127.0.0.1:1/v1",
	reasoning: true,
	input: ["text"],
	contextWindow: 272000,
	maxTokens: 128000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context: Context = {
	messages: [
		{ role: "system", content: "Answer questions about this project.", timestamp: 0 },
		{ role: "user", content: "Explain the parser.", timestamp: 0 },
	],
};

interface CapturedRequest {
	body: Record<string, any>;
	headers: Headers;
}

function harness(targetModel: Model<"openai-responses"> = model) {
	const requests: CapturedRequest[] = [];
	let transcriptReads = 0;
	let lastResult: SideResult | undefined;
	const captureStream = (m: Model<any>, ctx: Context, options?: SimpleStreamOptions) =>
		streamSimple(m, ctx, {
			...options,
			apiKey: "offline-test-key",
			maxRetries: 0,
			fetch: Object.assign(
				async (_url: string | URL | Request, init?: RequestInit) => {
					requests.push({ body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
					// Stop at the HTTP boundary. No provider call or simulated cache hit.
					throw new Error("offline test: request captured");
				},
				{ preconnect() {} },
			),
		});
	const ctx = {
		model: targetModel,
		thinkingLevel: "high",
		modelRegistry: { streamSimple: captureStream },
		sessionManager: {
			buildSessionProjection: () => {
				transcriptReads++;
				return { messages: structuredClone(context.messages) };
			},
		},
	} as unknown as ExtensionCommandContext;
	return {
		requests,
		transcriptReads: () => transcriptReads,
		result: () => lastResult!,
		async main() {
			await captureStream(targetModel, context, { sessionId, reasoning: "high", maxTokens: 2048 }).result();
			const request = requests.at(-1)!;
			recordSnapshot({
				sessionId,
				provider: targetModel.provider,
				modelId: targetModel.id,
				api: targetModel.api,
				payload: request.body,
			});
			return request;
		},
		async side(
			history: { question: string; response: string; createdAt: number }[] = [],
			extra: Pick<SideRequestOptions, "onBody"> = {},
		) {
			const before = requests.length;
			lastResult = await runSideQuestion({
				ctx,
				pi: {} as ExtensionAPI,
				sessionId,
				question: "What does that mean?",
				history,
				signal: new AbortController().signal,
				onText() {},
				...extra,
			});
			expect(requests).toHaveLength(before + 1);
			return requests.at(-1)!;
		},
	};
}

afterEach(resetSnapshot);

describe("Responses snapshot bodies", () => {
	test("recognizes array input, including requests without tools", () => {
		expect(isResponsesBody({ model: "test", input: [] })).toBe(true);
		for (const body of [null, undefined, "{}", { input: [] }, { model: "test", input: "hello" }, { messages: [] }]) {
			expect(isResponsesBody(body)).toBe(false);
		}
	});

	test("keeps opaque reasoning, tools, instructions and cache settings intact", () => {
		const body: ResponsesBody = {
			model: "test",
			instructions: "Original instructions",
			input: [
				{ role: "developer", content: "Original prompt" },
				{ type: "reasoning", id: "rs_original", encrypted_content: "opaque", summary: [] },
				{ type: "function_call", id: "fc_original", call_id: "call_original", name: "read", arguments: "{}" },
				{ type: "function_call_output", call_id: "call_original", output: "file contents" },
			],
			tools: [{ type: "function", name: "read", parameters: { type: "object", properties: {} } }],
			reasoning: { effort: "high", summary: "auto" },
			include: ["reasoning.encrypted_content"],
			max_output_tokens: 2048,
			prompt_cache_key: sessionId,
			prompt_cache_retention: "24h",
			prompt_cache_options: { ttl: "30m" },
			store: false,
		};
		const original = structuredClone(body);
		const after = appendResponsesSideTurns(body, [], "Question");
		expect(after.input.slice(0, body.input.length)).toEqual(original.input);
		expect({ ...after, input: original.input }).toEqual(original);
		expect(after.input).toHaveLength(original.input.length + 1);
		expect(body).toEqual(original);
	});

	test("moves trailing configuration_update past appended side turns while keeping earlier ones in place", () => {
		const earlierUpdate = { type: "configuration_update", reasoning: { effort: "medium" } };
		const trailingUpdate = { type: "configuration_update", reasoning: { effort: "high" } };
		const body: ResponsesBody = {
			model: "gpt-6-astra",
			input: [
				{ role: "developer", content: "Original prompt" },
				{ role: "user", content: [{ type: "input_text", text: "first" }] },
				earlierUpdate,
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] },
				{ type: "function_call_output", call_id: "call_1", output: "file contents" },
				trailingUpdate,
			],
		};
		const original = structuredClone(body);
		const after = appendResponsesSideTurns(body, [{ question: "q1", answer: "a1" }], "q2");
		expect(after.input).toEqual([
			...original.input.slice(0, -1),
			{ role: "user", content: [{ type: "input_text", text: "q1" }] },
			{ role: "assistant", content: "a1" },
			{ role: "user", content: [{ type: "input_text", text: wrapQuestion("q2") }] },
			trailingUpdate,
		]);
		expect(body).toEqual(original);
	});
});

describe("Responses request cache reuse", () => {
	test("a side question preserves the captured input and every other body field", async () => {
		const h = harness();
		const main = await h.main();
		const side = await h.side();
		const { input: mainInput, ...mainOptions } = main.body;
		const { input: sideInput, ...sideOptions } = side.body;
		expect(sideOptions).toEqual(mainOptions);
		expect(sideInput.slice(0, mainInput.length)).toEqual(mainInput);
		expect(sideInput.slice(mainInput.length)).toEqual([
			{ role: "user", content: [{ type: "input_text", text: wrapQuestion("What does that mean?") }] },
		]);
		expect(h.transcriptReads()).toBe(0);
	});

	test("a captured body still needs session options to preserve HTTP routing headers", async () => {
		const h = harness();
		const main = await h.main();
		const side = await h.side();
		for (const header of ["session-id", "x-client-request-id"]) {
			expect(main.headers.get(header)).toBe(sessionId);
			expect(side.headers.get(header)).toBe(sessionId);
		}
	});

	test("the rebuild path also retains the session cache key and routing headers", async () => {
		resetSnapshot();
		const h = harness();
		const side = await h.side();
		expect(h.requests).toHaveLength(1);
		expect(h.transcriptReads()).toBe(1);
		expect(side.body.prompt_cache_key).toBe(sessionId);
		expect(side.headers.get("session-id")).toBe(sessionId);
		expect(side.headers.get("x-client-request-id")).toBe(sessionId);
	});

	test("repeated side questions append history without changing the snapshot", async () => {
		const h = harness();
		const main = await h.main();
		const original = structuredClone(main.body);
		await h.side();
		const side = await h.side([{ question: "Earlier question", response: "Earlier answer", createdAt: 0 }]);
		expect(side.body.input.slice(0, original.input.length)).toEqual(original.input);
		expect(side.body.input.slice(original.input.length)).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "Earlier question" }] },
			{ role: "assistant", content: "Earlier answer" },
			{ role: "user", content: [{ type: "input_text", text: wrapQuestion("What does that mean?") }] },
		]);
		expect(main.body).toEqual(original);
		expect(h.transcriptReads()).toBe(0);
	});

	test("a supportsMidConvoEffort Responses snapshot keeps trailing configuration_update at the end", async () => {
		const midEffortModel: Model<"openai-responses"> = {
			...model,
			compat: { supportsMidConvoEffort: true },
		};
		const h = harness(midEffortModel);
		const main = await h.main();
		expect(main.body.input.at(-1)).toEqual({ type: "configuration_update", reasoning: { effort: "high" } });

		const side = await h.side();
		expect(h.transcriptReads()).toBe(0);
		expect(side.body.input.slice(0, main.body.input.length - 1)).toEqual(main.body.input.slice(0, -1));
		expect(side.body.input.slice(main.body.input.length - 1)).toEqual([
			{ role: "user", content: [{ type: "input_text", text: wrapQuestion("What does that mean?") }] },
			{ type: "configuration_update", reasoning: { effort: "high" } },
		]);
	});
});

/**
 * What the debug log is told about each request. Every request here stops at
 * the HTTP boundary, so these also show the trace surviving a failed send.
 */
describe("request trace", () => {
	test("the snapshot path reports itself, the snapshot's age, and the body as it went out", async () => {
		const h = harness();
		const main = await h.main();
		const seen: { sent: unknown; prefix: unknown }[] = [];
		const side = await h.side([{ question: "Earlier question", response: "Earlier answer", createdAt: 0 }], {
			onBody: (sent, prefix) => seen.push({ sent, prefix }),
		});
		const trace = h.result().trace!;
		expect(trace).toMatchObject({
			provider: model.provider,
			modelId: model.id,
			api: model.api,
			path: "snapshot",
			historyTurns: 1,
		});
		expect(trace.reason).toBeUndefined();
		expect(trace.snapshotAgeMs).toBeGreaterThanOrEqual(0);
		expect(seen).toHaveLength(1);
		expect(JSON.parse(JSON.stringify(seen[0]!.sent))).toEqual(side.body);
		expect(seen[0]!.prefix).toEqual(main.body);
	});

	test("the rebuild path names its reason and hands over the body the adapter built", async () => {
		const h = harness();
		const seen: { sent: unknown; prefix: unknown }[] = [];
		const side = await h.side([], { onBody: (sent, prefix) => seen.push({ sent, prefix }) });
		const trace = h.result().trace!;
		expect(trace).toMatchObject({ path: "rebuild", reason: "no-snapshot", historyTurns: 0 });
		expect(trace.snapshotAgeMs).toBeUndefined();
		expect(seen).toHaveLength(1);
		expect(JSON.parse(JSON.stringify(seen[0]!.sent))).toEqual(side.body);
		expect(seen[0]!.prefix).toBeUndefined();
	});

	test("a snapshot taken under another model is reported as a model change", async () => {
		const h = harness();
		recordSnapshot({ sessionId, provider: model.provider, modelId: "another-model", api: model.api, payload: { model: "x", input: [] } });
		await h.side();
		expect(h.result().trace).toMatchObject({ path: "rebuild", reason: "model-changed" });
	});

	test("an observer that throws does not stop the request", async () => {
		const h = harness();
		await h.main();
		await h.side([], {
			onBody: () => {
				throw new Error("observer broke");
			},
		});
		expect(h.result().trace?.path).toBe("snapshot");
	});
});
