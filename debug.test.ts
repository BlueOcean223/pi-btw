/**
 * The debug log: what one line says, where it goes, and that writing it can
 * never take a side question down with it.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BODY_DIR,
	type DebugEntry,
	debugDir,
	debugMode,
	debugRecord,
	debugSummary,
	LOG_FILE,
	measureBody,
	resetDebugNotices,
	writeDebugRecord,
} from "./debug.ts";
import type { SideResult } from "./request.ts";

const answered: SideResult = {
	response: "WBC is the white blood cell count.",
	synthetic: false,
	aborted: false,
	usage: { input: 38, output: 412, cacheRead: 101233, cacheWrite: 0 },
	stopReason: "stop",
	trace: {
		provider: "anthropic",
		modelId: "claude-opus-5-5",
		api: "anthropic-messages",
		path: "snapshot",
		snapshotAgeMs: 48210,
		historyTurns: 2,
	},
};

function entry(overrides: Partial<DebugEntry> = {}): DebugEntry {
	return {
		startedAt: Date.UTC(2026, 9, 19, 10, 21, 3, 114),
		finishedAt: Date.UTC(2026, 9, 19, 10, 21, 8, 234),
		sessionId: "s1",
		question: "WBC 在这份 diff 里是什么",
		result: answered,
		sent: { bodyBytes: 413391, prefixBytes: 412880, text: '{\n  "model": "m"\n}' },
		...overrides,
	};
}

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-btw-debug-"));
	resetDebugNotices();
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function lines(): Record<string, unknown>[] {
	return readFileSync(join(dir, LOG_FILE), "utf8")
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
}

describe("debugMode", () => {
	test("is off when unset, empty, or set to an off value", () => {
		// Passing `undefined` reads the environment, where a shell used for
		// debugging has the variable set.
		const inherited = process.env.PI_BTW_DEBUG;
		delete process.env.PI_BTW_DEBUG;
		try {
			for (const value of [undefined, "", "  ", "0", "false", "OFF"]) expect(debugMode(value)).toBe("off");
		} finally {
			if (inherited !== undefined) process.env.PI_BTW_DEBUG = inherited;
		}
	});

	test("writes bodies only when asked for by name", () => {
		expect(debugMode("body")).toBe("body");
		expect(debugMode(" Body ")).toBe("body");
		for (const value of ["1", "true", "yes"]) expect(debugMode(value)).toBe("line");
	});
});

describe("debugDir", () => {
	/** pi lists every `.jsonl` under its session directories as a session. */
	test("sits under the agent directory, outside the sessions", () => {
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			expect(debugDir()).toBe(join(dir, "btw"));
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		}
	});
});

describe("measureBody", () => {
	test("counts UTF-8 bytes of the JSON, not characters", () => {
		expect(measureBody({ q: "旁问" }, undefined, false)).toEqual({ bodyBytes: JSON.stringify({ q: "旁问" }).length + 4 });
	});

	test("measures the prefix only when there is one, and keeps the text only when asked", () => {
		const measured = measureBody({ a: 1, b: 2 }, { a: 1 }, true);
		expect(measured.bodyBytes).toBe(13);
		expect(measured.prefixBytes).toBe(7);
		expect(JSON.parse(measured.text!)).toEqual({ a: 1, b: 2 });
		expect(measured.text).toContain("\n");
		expect(measureBody({ a: 1 }, undefined, false)).toEqual({ bodyBytes: 7 });
	});

	test("leaves a body that will not serialize unmeasured", () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		expect(measureBody(circular, undefined, true)).toEqual({});
	});
});

describe("debugRecord", () => {
	test("carries the route, the cache numbers and the question, but not the answer", () => {
		const record = JSON.parse(JSON.stringify(debugRecord(entry())));
		expect(record).toEqual({
			ts: "2026-10-19T10:21:03.114Z",
			pid: process.pid,
			session: "s1",
			provider: "anthropic",
			model: "claude-opus-5-5",
			api: "anthropic-messages",
			path: "snapshot",
			snapshotAgeMs: 48210,
			prefixBytes: 412880,
			bodyBytes: 413391,
			historyTurns: 2,
			durationMs: 5120,
			outcome: "answered",
			stopReason: "stop",
			usage: { input: 38, output: 412, cacheRead: 101233, cacheWrite: 0 },
			question: "WBC 在这份 diff 里是什么",
		});
		expect(JSON.stringify(record)).not.toContain(answered.response);
	});

	test("keeps the extension's own text for a request that did not produce an answer", () => {
		const failed: SideResult = {
			response: "(API error: 529 overloaded)",
			synthetic: true,
			aborted: false,
			trace: { ...answered.trace!, path: "rebuild", reason: "ends-with-system", captureError: "DataCloneError: no" },
		};
		const record = debugRecord(entry({ result: failed, sent: undefined }));
		expect(record).toMatchObject({
			path: "rebuild",
			reason: "ends-with-system",
			captureError: "DataCloneError: no",
			outcome: "synthetic",
			detail: "(API error: 529 overloaded)",
		});
		expect(debugRecord(entry({ result: { response: "", synthetic: false, aborted: true } })).outcome).toBe("aborted");
	});
});

describe("debugSummary", () => {
	test("names the path, and the reason when it was rebuilt", () => {
		expect(debugSummary(answered)).toBe("/btw snapshot cacheRead=101233 cacheWrite=0 input=38");
		const rebuilt: SideResult = { ...answered, trace: { ...answered.trace!, path: "rebuild", reason: "model-changed" } };
		expect(debugSummary(rebuilt)).toBe("/btw rebuild(model-changed) cacheRead=101233 cacheWrite=0 input=38");
	});

	test("says so when nothing was sent, or the request was cut short", () => {
		expect(debugSummary({ response: "x", synthetic: true, aborted: false })).toBe("/btw no-request");
		expect(debugSummary({ response: "", synthetic: false, aborted: true, trace: answered.trace })).toBe(
			"/btw snapshot aborted",
		);
	});
});

describe("writeDebugRecord", () => {
	test("off writes nothing", () => {
		expect(writeDebugRecord("off", entry(), dir)).toBeUndefined();
		expect(readdirSync(dir)).toEqual([]);
	});

	test("line mode appends one line per side question and keeps no bodies", () => {
		writeDebugRecord("line", entry(), dir);
		writeDebugRecord("line", entry({ question: "second" }), dir);
		expect(lines().map((line) => line.question)).toEqual(["WBC 在这份 diff 里是什么", "second"]);
		expect(lines()[0]!.bodyFile).toBeUndefined();
		expect(readdirSync(dir)).toEqual([LOG_FILE]);
	});

	test("the log is readable by its owner only", () => {
		writeDebugRecord("body", entry(), dir);
		expect(statSync(join(dir, LOG_FILE)).mode & 0o777).toBe(0o600);
		const body = lines()[0]!.bodyFile as string;
		expect(statSync(body).mode & 0o777).toBe(0o600);
	});

	test("body mode writes the body beside the log and names it in the line", () => {
		writeDebugRecord("body", entry(), dir);
		const body = lines()[0]!.bodyFile as string;
		expect(body.startsWith(join(dir, BODY_DIR))).toBe(true);
		expect(readFileSync(body, "utf8")).toBe('{\n  "model": "m"\n}');
	});

	test("a body that would not serialize is noted, and its line still lands", () => {
		writeDebugRecord("body", entry({ sent: { bodyBytes: 3 } }), dir);
		expect(lines()[0]).toMatchObject({ bodyError: "body did not serialize" });
		expect(lines()[0]!.bodyFile).toBeUndefined();
	});

	test("a body that cannot be written still leaves its line", () => {
		writeFileSync(join(dir, BODY_DIR), "in the way");
		const notice = writeDebugRecord("body", entry(), dir);
		expect(notice?.type).toBe("warning");
		expect(lines()[0]!.bodyError).toBeDefined();
		expect(lines()[0]!.question).toBe("WBC 在这份 diff 里是什么");
	});

	test("says where the log is the first time only", () => {
		expect(writeDebugRecord("line", entry(), dir)).toEqual({ text: `/btw 调试日志：${join(dir, LOG_FILE)}`, type: "info" });
		expect(writeDebugRecord("line", entry(), dir)).toBeUndefined();
	});

	test("a log that cannot be written never throws, and warns once", () => {
		const blocked = join(dir, "not-a-directory");
		writeFileSync(blocked, "");
		let first: ReturnType<typeof writeDebugRecord>;
		expect(() => {
			first = writeDebugRecord("line", entry(), blocked);
		}).not.toThrow();
		expect(first!.type).toBe("warning");
		expect(first!.text).toStartWith("/btw 调试日志写入失败：");
		expect(writeDebugRecord("line", entry(), blocked)).toBeUndefined();
	});
});
