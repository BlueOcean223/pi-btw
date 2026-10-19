/**
 * Evidence for `/btw`, kept on disk while `PI_BTW_DEBUG` is set.
 *
 * The side questions themselves stay in memory (see history.ts). This is a
 * separate, write-only record: one JSON line per side question saying how its
 * request was built and what the cache did with it, so whether it went out as
 * intended and whether it hit can still be checked after the process is gone.
 * Nothing reads it back. Restoring history from it would make it the
 * persistence that history.ts deliberately does not have.
 *
 * `PI_BTW_DEBUG=body` also keeps each request body, in a file of its own. That
 * body is the whole main context, so it is never written by default.
 */

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { SideResult } from "./request.ts";

export type DebugMode = "off" | "line" | "body";

/** Unset, empty, `0`, `false` or `off` is off. `body` adds the bodies. Any other value writes the line alone. */
export function debugMode(value: string | undefined = process.env.PI_BTW_DEBUG): DebugMode {
	const normalized = value?.trim().toLowerCase() ?? "";
	if (normalized === "" || normalized === "0" || normalized === "false" || normalized === "off") return "off";
	return normalized === "body" ? "body" : "line";
}

/**
 * Beside pi's own state, and outside the session directories: pi lists every
 * `.jsonl` it finds in those as a session.
 */
export function debugDir(): string {
	return join(getAgentDir(), "btw");
}

export const LOG_FILE = "debug.jsonl";
export const BODY_DIR = "bodies";

/** The body a side question sent, measured as the adapter handed it over. */
export interface SentBody {
	/** UTF-8 length of the body as JSON. */
	bodyBytes?: number;
	/** The same for the captured main request it was built on. Snapshot path only. */
	prefixBytes?: number;
	/** The body, indented so two of them diff line by line. `body` mode only. */
	text?: string;
}

/**
 * Measure a body on its way out.
 *
 * JSON is what most adapters put on the wire, so its length stands in for the
 * request size. A body that will not serialize is left unmeasured.
 */
export function measureBody(sent: unknown, prefix: unknown, keepText: boolean): SentBody {
	const measured: SentBody = {};
	const bodyBytes = jsonBytes(sent);
	if (bodyBytes !== undefined) measured.bodyBytes = bodyBytes;
	if (prefix !== undefined) {
		const prefixBytes = jsonBytes(prefix);
		if (prefixBytes !== undefined) measured.prefixBytes = prefixBytes;
	}
	if (keepText) {
		try {
			measured.text = JSON.stringify(sent, null, 2);
		} catch {
			// Nothing to keep.
		}
	}
	return measured;
}

function jsonBytes(value: unknown): number | undefined {
	try {
		const json = JSON.stringify(value);
		return json === undefined ? undefined : Buffer.byteLength(json);
	} catch {
		return undefined;
	}
}

export interface DebugEntry {
	startedAt: number;
	finishedAt: number;
	sessionId: string;
	question: string;
	result: SideResult;
	sent?: SentBody;
}

/**
 * One log line. Fields that do not apply are left out rather than nulled.
 *
 * `outcome` separates a model answer from the extension's own text: an API
 * error, a tool call, a missing model. For the latter, `detail` carries that
 * text. The answer itself is not logged.
 */
export function debugRecord(entry: DebugEntry, files: { bodyFile?: string; bodyError?: string } = {}): Record<string, unknown> {
	const { result } = entry;
	const trace = result.trace;
	return {
		ts: new Date(entry.startedAt).toISOString(),
		pid: process.pid,
		session: entry.sessionId,
		provider: trace?.provider,
		model: trace?.modelId,
		api: trace?.api,
		path: trace?.path,
		reason: trace?.reason,
		snapshotAgeMs: trace?.snapshotAgeMs,
		captureError: trace?.captureError,
		prefixBytes: entry.sent?.prefixBytes,
		bodyBytes: entry.sent?.bodyBytes,
		historyTurns: trace?.historyTurns,
		transport: trace?.transport,
		durationMs: entry.finishedAt - entry.startedAt,
		outcome: result.aborted ? "aborted" : result.synthetic ? "synthetic" : "answered",
		detail: result.synthetic ? result.response : undefined,
		stopReason: result.stopReason,
		fallbackNotice: result.fallbackNotice,
		usage: result.usage,
		bodyFile: files.bodyFile,
		bodyError: files.bodyError,
		question: entry.question,
	};
}

/** The `notify` line after each answer: the path taken, then what the cache did. */
export function debugSummary(result: SideResult): string {
	const trace = result.trace;
	const parts = [!trace ? "no-request" : trace.reason ? `${trace.path}(${trace.reason})` : trace.path];
	if (result.aborted) parts.push("aborted");
	if (result.usage) {
		const { cacheRead, cacheWrite, input } = result.usage;
		parts.push(`cacheRead=${cacheRead}`, `cacheWrite=${cacheWrite}`, `input=${input}`);
	}
	return `/btw ${parts.join(" ")}`;
}

export interface DebugNotice {
	text: string;
	type: "info" | "warning";
}

let announced = false;
let warned = false;
let bodySeq = 0;

/**
 * Append one line, and in `body` mode write the body beside it first so the
 * line can name its file.
 *
 * Returns what is worth telling the user, once per process each: where the
 * log is, the first time a line lands, and why a write failed, the first time
 * one does. A failed body write still leaves its line. Nothing here throws.
 */
export function writeDebugRecord(mode: DebugMode, entry: DebugEntry, dir: string = debugDir()): DebugNotice | undefined {
	if (mode === "off") return undefined;
	let failure: string | undefined;

	const files: { bodyFile?: string; bodyError?: string } = {};
	if (mode === "body") {
		if (entry.sent?.text === undefined) {
			// No request went out, or its body would not serialize.
			if (entry.sent) files.bodyError = "body did not serialize";
		} else {
			try {
				const bodies = join(dir, BODY_DIR);
				mkdirSync(bodies, { recursive: true, mode: 0o700 });
				const file = join(bodies, bodyFileName(entry.startedAt));
				writeFileSync(file, entry.sent.text, { mode: 0o600 });
				files.bodyFile = file;
			} catch (error) {
				files.bodyError = errorText(error);
				failure = files.bodyError;
			}
		}
	}

	const log = join(dir, LOG_FILE);
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// One write per line, so lines from two pi processes do not interleave.
		appendFileSync(log, `${JSON.stringify(debugRecord(entry, files))}\n`, { mode: 0o600 });
	} catch (error) {
		failure = errorText(error);
	}

	if (failure !== undefined) {
		if (warned) return undefined;
		warned = true;
		return { text: `/btw 调试日志写入失败：${failure}`, type: "warning" };
	}
	if (announced) return undefined;
	announced = true;
	return { text: `/btw 调试日志：${log}`, type: "info" };
}

function bodyFileName(startedAt: number): string {
	const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, "-");
	return `${stamp}-${process.pid}-${++bodySeq}.json`;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Test seam. Not called by the extension. */
export function resetDebugNotices(): void {
	announced = false;
	warned = false;
}
