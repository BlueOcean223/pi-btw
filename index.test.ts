/**
 * Extension wiring: `session_shutdown` cancels inflight `/btw` requests cleanly
 * so `/reload` or a session switch never leaks a collapsed background stream.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getHistory, getInflight, resetAllHistory } from "./history.ts";
import btw from "./index.ts";
import type { PanelExit } from "./panel.ts";
import { resetSnapshot } from "./snapshot.ts";

afterEach(() => {
	resetAllHistory();
	resetSnapshot();
});

const TEST_MODEL = {
	id: "test-model",
	name: "test model",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "http://127.0.0.1:1",
	reasoning: false,
	input: ["text"],
	contextWindow: 200000,
	maxTokens: 8192,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as Model<any>;

/** A stream that stays open until its AbortSignal fires. */
function hangingStream(signal: AbortSignal | undefined) {
	let finish!: () => void;
	const closed = new Promise<void>((resolve) => {
		finish = resolve;
	});
	if (signal?.aborted) finish();
	else signal?.addEventListener("abort", () => finish(), { once: true });

	return {
		async *[Symbol.asyncIterator]() {
			await closed;
		},
		async result(): Promise<AssistantMessage> {
			await closed;
			return {
				role: "assistant",
				content: [],
				api: TEST_MODEL.api,
				provider: TEST_MODEL.provider,
				model: TEST_MODEL.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "aborted",
				timestamp: 0,
			};
		},
	};
}

function setup() {
	const handlers = new Map<string, ((...args: any[]) => any)[]>();
	let btwHandler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	const signals: AbortSignal[] = [];

	const pi = {
		on(event: string, handler: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
			if (name === "btw") btwHandler = def.handler;
		},
		getThinkingLevel: () => "off",
		getSettings: () => ({}),
		getAllTools: () => [],
		getActiveTools: () => [],
	} as unknown as ExtensionAPI;

	btw(pi);

	function makeCtx(sessionId: string, custom: () => Promise<PanelExit>): ExtensionCommandContext {
		return {
			mode: "tui",
			hasUI: true,
			model: TEST_MODEL,
			thinkingLevel: "off",
			getSystemPrompt: () => "You are pi.",
			sessionManager: {
				getSessionId: () => sessionId,
				buildSessionProjection: () => ({
					messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
				}),
			},
			modelRegistry: {
				streamSimple: (_m: Model<any>, _c: unknown, options?: { signal?: AbortSignal }) => {
					if (options?.signal) signals.push(options.signal);
					return hangingStream(options?.signal);
				},
			},
			ui: {
				custom,
				notify: () => {},
			},
		} as unknown as ExtensionCommandContext;
	}

	async function emitShutdown(reason: "quit" | "reload" | "new" | "resume" | "fork") {
		for (const handler of handlers.get("session_shutdown") ?? []) {
			await handler({ type: "session_shutdown", reason }, {});
		}
	}

	return {
		btwHandler: () => btwHandler!,
		signals,
		makeCtx,
		emitShutdown,
	};
}

describe("session_shutdown", () => {
	test("aborts a collapsed background /btw request and clears inflight state", async () => {
		const { btwHandler, signals, makeCtx, emitShutdown } = setup();
		const ctx = makeCtx("sess-collapsed", async () => "collapse");

		await btwHandler()("what is WBC?", ctx);
		const inflight = getInflight("sess-collapsed");
		expect(inflight).toBeDefined();
		expect(signals).toHaveLength(1);
		expect(signals[0]!.aborted).toBe(false);

		await emitShutdown("reload");

		expect(signals[0]!.aborted).toBe(true);
		expect(getInflight("sess-collapsed")).toBeUndefined();
		const settled = await inflight!.settled;
		expect(settled.aborted).toBe(true);
		expect(getHistory("sess-collapsed")).toEqual([]);
	});

	test("aborts an active open-panel /btw request on session_shutdown", async () => {
		const { btwHandler, signals, makeCtx, emitShutdown } = setup();
		let closePanel!: (exit: PanelExit) => void;
		const panelOpen = new Promise<PanelExit>((resolve) => {
			closePanel = resolve;
		});
		const ctx = makeCtx("sess-open", () => panelOpen);

		const commandDone = btwHandler()("still open?", ctx);
		const inflight = getInflight("sess-open");
		expect(inflight).toBeDefined();
		expect(signals).toHaveLength(1);
		expect(signals[0]!.aborted).toBe(false);

		await emitShutdown("resume");

		expect(signals[0]!.aborted).toBe(true);
		expect(getInflight("sess-open")).toBeUndefined();
		const settled = await inflight!.settled;
		expect(settled.aborted).toBe(true);

		closePanel("dismiss");
		await commandDone;
		expect(getHistory("sess-open")).toEqual([]);
	});
});
