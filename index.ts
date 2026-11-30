/**
 * pi-btw — `/btw`, a side question answered from the main conversation's own
 * context while the main task keeps running.
 *
 * `/btw what is WBC in this diff` opens a panel where the editor was and
 * answers in one shot. The main agent is not steered, not interrupted, and
 * never sees the question: nothing here reaches the session file or the
 * transcript, so the next main turn carries the same bytes it would have
 * carried anyway.
 *
 * The side question shares the main request's prefix — same system prompt, same
 * tool schemas, same messages — because that prefix is already in the provider's
 * cache. It cannot call those tools; the schemas are there for the cache, and
 * nothing feeds a tool result back. An empty `/btw` reopens the last one, or
 * reattaches to one still in flight.
 *
 * Registered as an extension command, which pi dispatches before the prompt is
 * queued and therefore while the agent is mid-tool. A user message or
 * `sendUserMessage` would instead become a steer or a follow-up.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import {
	abortAllInflight,
	appendExchange,
	clearHistory,
	clearInflight,
	type Exchange,
	getHistory,
	getInflight,
	type Inflight,
	notifyInflight,
	setInflight,
} from "./history.ts";
import {
	type DebugEntry,
	type DebugMode,
	debugMode,
	debugSummary,
	measureBody,
	type SentBody,
	writeDebugRecord,
} from "./debug.ts";
import { createPanel, type PanelExit, type PanelItem } from "./panel.ts";
import { runSideQuestion, shouldRemember, type SideResult } from "./request.ts";
import { notePendingHeaders, recordSnapshot } from "./snapshot.ts";

const USAGE = "用法：/btw <问题>";
const TUI_ONLY = "/btw 只在交互界面可用，这次没有发出请求";

/**
 * Say something in a mode that has no extension UI.
 *
 * `print` and `json` bind an extension mode but no UI context, so the runner
 * falls back to a no-op `notify`. Relying on it there makes `/btw` do nothing
 * at all and say nothing about it. stderr leaves the mode's own stdout
 * contract — the answer text, or the event stream — untouched.
 */
function announce(ctx: ExtensionCommandContext, message: string): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, "warning");
		return;
	}
	process.stderr.write(`${message}\n`);
}

export default function btw(pi: ExtensionAPI) {
	pi.on("before_provider_request", (event, ctx) => {
		const model = ctx.model;
		if (!model) return;
		try {
			recordSnapshot({
				sessionId: ctx.sessionManager.getSessionId(),
				provider: model.provider,
				modelId: model.id,
				api: model.api,
				payload: event.payload,
			});
		} catch {
			// `recordSnapshot` already drops a body that will not clone. Whatever
			// else goes wrong here, the main request must not be disturbed; the
			// rebuild path covers the side question.
		}
		// Observe only. Returning a payload here would rewrite the main request.
		return undefined;
	});

	// Observe only, like the body hook: the handler must not edit the headers.
	pi.on("before_provider_headers", (event) => {
		notePendingHeaders(event.headers);
	});

	pi.on("session_shutdown", () => {
		abortAllInflight();
	});

	pi.registerCommand("btw", {
		description: "Ask a side question without interrupting the main task",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const question = args.trim();
			if (ctx.mode !== "tui") {
				announce(ctx, TUI_ONLY);
				return;
			}
			if (!question) {
				await reopen(ctx);
				return;
			}
			await ask(pi, ctx, question);
		},
	});
}

/** Start a side question, or reattach to the identical one already running. */
async function ask(pi: ExtensionAPI, ctx: ExtensionCommandContext, question: string): Promise<void> {
	const sessionId = ctx.sessionManager.getSessionId();
	const open = getInflight(sessionId);

	let request: Inflight;
	if (open && open.question === question && !open.result) {
		request = open;
	} else {
		// Two side questions at once would race for the same panel and file two
		// exchanges in an order neither of them chose. The newer one wins; an
		// exchange already stored stays stored.
		open?.controller.abort();
		request = start(pi, ctx, sessionId, question);
	}

	await showPanel(ctx, sessionId, request);
}

/** Empty `/btw`: reattach to an open request, or reopen the last answer. */
async function reopen(ctx: ExtensionCommandContext): Promise<void> {
	const sessionId = ctx.sessionManager.getSessionId();
	const request = getInflight(sessionId);
	if (!request && getHistory(sessionId).length === 0) {
		ctx.ui.notify(USAGE, "info");
		return;
	}
	await showPanel(ctx, sessionId, request);
}

function start(pi: ExtensionAPI, ctx: ExtensionCommandContext, sessionId: string, question: string): Inflight {
	const controller = new AbortController();
	// The exchanges as of now. A later `x` clears the stored list without
	// changing what this request already committed to sending.
	const history = getHistory(sessionId);
	const debug = debugMode();
	const startedAt = Date.now();
	let sent: SentBody | undefined;

	const request: Inflight = {
		sessionId,
		question,
		controller,
		text: "",
		listeners: new Set(),
		settled: undefined as unknown as Promise<SideResult>,
	};

	request.settled = (async () => {
		let result: SideResult;
		try {
			result = await runSideQuestion({
				ctx,
				pi,
				sessionId,
				question,
				history,
				signal: controller.signal,
				onText: (text) => {
					request.text = text;
					notifyInflight(request);
				},
				...(debug === "off"
					? {}
					: {
							onBody: (body: unknown, prefix: unknown) => {
								sent = measureBody(body, prefix, debug === "body");
							},
						}),
			});
		} catch (error) {
			result = {
				response: `(API error: ${error instanceof Error ? error.message : String(error)})`,
				synthetic: true,
				aborted: false,
			};
		}

		request.result = result;
		// Filed under the session that asked, not the one that happens to be
		// open when the answer lands — the two differ whenever the panel was
		// collapsed and the user switched sessions while the request ran, and
		// the answer belongs to the session whose context produced it.
		if (shouldRemember(result)) {
			appendExchange(sessionId, {
				question,
				response: result.response,
				...(result.fallbackNotice ? { fallbackNotice: result.fallbackNotice } : {}),
				createdAt: Date.now(),
			});
		}
		clearInflight(request);
		notifyInflight(request);
		reportDebug(ctx, debug, { startedAt, finishedAt: Date.now(), sessionId, question, result, sent });
		return result;
	})();

	setInflight(request);
	return request;
}

/**
 * Debug evidence, off unless `PI_BTW_DEBUG` is set.
 *
 * The numbers are how you tell whether the shared prefix actually hit: a second
 * side question on the snapshot path should read most of the context from
 * cache and write almost nothing. There the prefix is the main request's own
 * bytes, so a read of zero points at an expired entry or a different route,
 * and `snapshotAgeMs` in the log tells the two apart. On the rebuild path the
 * prefix is re-derived and may simply differ.
 *
 * The `notify` line is gone in seconds; the log line written first is not.
 */
function reportDebug(ctx: ExtensionCommandContext, mode: DebugMode, entry: DebugEntry): void {
	if (mode === "off") return;
	const notice = writeDebugRecord(mode, entry);
	try {
		ctx.ui.notify(debugSummary(entry.result), "info");
		if (notice) ctx.ui.notify(notice.text, notice.type);
	} catch {
		// The session this answer belongs to is gone. The log line already has it.
	}
}

function storedItem(exchange: Exchange): PanelItem {
	return {
		question: exchange.question,
		text: () => exchange.response,
		pending: () => false,
		notice: () => exchange.fallbackNotice,
	};
}

function liveItem(request: Inflight): PanelItem {
	return {
		question: request.question,
		text: () => request.result?.response ?? request.text,
		pending: () => request.result === undefined,
		notice: () => request.result?.fallbackNotice,
	};
}

async function showPanel(ctx: ExtensionCommandContext, sessionId: string, request: Inflight | undefined): Promise<void> {
	const stored = getHistory(sessionId);
	const items = stored.map(storedItem);
	if (request) items.push(liveItem(request));
	if (items.length === 0) {
		ctx.ui.notify(USAGE, "info");
		return;
	}

	const exit: PanelExit = await ctx.ui.custom<PanelExit>(
		createPanel({
			items,
			subscribe: request
				? (onChange) => {
						request.listeners.add(onChange);
						return () => request.listeners.delete(onChange);
					}
				: undefined,
			// The kept index maps back onto `stored` because the panel was handed
			// those exchanges in order. Past the end it is the open request, which
			// has nothing stored yet and files itself when it lands.
			clearHistory: (keptIndex) => clearHistory(sessionId, stored[keptIndex]),
			copy: (text) => {
				void copyToClipboard(text).catch(() => ctx.ui.notify("复制失败", "error"));
			},
			notify: (message, type) => ctx.ui.notify(message, type),
		}),
	);

	// Escape is the only key that cancels. Collapsing leaves the request open so
	// an empty `/btw` can pick the same answer back up.
	if (exit === "dismiss" && request && request.result === undefined) {
		request.controller.abort();
		clearInflight(request);
	}
}
