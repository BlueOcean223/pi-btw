/**
 * The panel's two pieces of arithmetic, kept out of the component so they can
 * be checked without a terminal.
 */

import { describe, expect, spyOn, test } from "bun:test";
import { KeybindingsManager, Markdown, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { bodyHeight, createPanel, HISTORY_WINDOW, HOST_ROWS, historyWindow, type PanelItem } from "./panel.ts";

describe("historyWindow", () => {
	/** Cursor on the live question, i.e. past every earlier one. */
	const atLive = (count: number) => count;

	test("lists every earlier question while they fit", () => {
		expect(historyWindow(3, atLive(3))).toEqual({ start: 0, shown: 3, hidden: 0 });
		expect(historyWindow(HISTORY_WINDOW, atLive(HISTORY_WINDOW))).toEqual({
			start: 0,
			shown: HISTORY_WINDOW,
			hidden: 0,
		});
	});

	test("collapses the rest into a count once past the window", () => {
		expect(historyWindow(19, atLive(19))).toEqual({
			start: 19 - HISTORY_WINDOW,
			shown: HISTORY_WINDOW,
			hidden: 19 - HISTORY_WINDOW,
		});
	});

	test("a first question has nothing above it", () => {
		expect(historyWindow(0, atLive(0))).toEqual({ start: 0, shown: 0, hidden: 0 });
	});

	/**
	 * Paging back past the window has to bring the window with it. Otherwise the
	 * answer area changes while every drawn row stays unmarked, and there is
	 * nothing on screen saying which question produced what is being read.
	 */
	test("the window slides back to keep the cursor drawn", () => {
		const { start, shown, hidden } = historyWindow(19, 2);
		expect(start).toBe(2);
		expect(shown).toBe(HISTORY_WINDOW);
		expect(hidden).toBe(2);
		expect(2 >= start && 2 < start + shown).toBe(true);
	});

	test("the cursor is inside the drawn window wherever it sits", () => {
		for (let cursor = 0; cursor <= 19; cursor++) {
			const { start, shown } = historyWindow(19, cursor);
			const drawn = cursor >= start && cursor < start + shown;
			// The live question is drawn by its own row, not from this window.
			expect(drawn || cursor === 19).toBe(true);
		}
	});
});

describe("bodyHeight", () => {
	test("grows with the terminal", () => {
		expect(bodyHeight(30, 2)).toBeGreaterThan(bodyHeight(20, 2));
	});

	test("gives up the rows the question list takes", () => {
		expect(bodyHeight(30, 8)).toBe(bodyHeight(30, 2) - 6);
	});

	test("still leaves an answer area on a short terminal", () => {
		expect(bodyHeight(8, 8)).toBeGreaterThanOrEqual(3);
	});

	test("stops growing, so the panel never swallows the transcript", () => {
		expect(bodyHeight(200, 2)).toBe(bodyHeight(400, 2));
	});
});

/** A panel wired to stub deps, with the calls it made recorded. */
function mount(
	questions: string[],
	options: {
		rows?: number;
		answer?: (question: string) => string;
		notice?: (question: string) => string | undefined;
		keybindings?: KeybindingsManager | Record<string, unknown>;
		subscribe?: (onChange: () => void) => () => void;
	} = {},
) {
	const answer = options.answer ?? ((question: string) => `answer to ${question}`);
	const notice = options.notice ?? (() => undefined);
	const items: PanelItem[] = questions.map((question) => ({
		question,
		text: () => answer(question),
		pending: () => false,
		notice: () => notice(question),
	}));
	const calls = { cleared: [] as number[], copied: [] as string[], exits: [] as string[] };
	const factory = createPanel({
		items,
		subscribe: options.subscribe,
		clearHistory: (keptIndex) => calls.cleared.push(keptIndex),
		copy: (text) => calls.copied.push(text),
		notify: () => {},
	});
	const tui = { terminal: { rows: options.rows ?? 40, columns: 80 }, requestRender: () => {} };
	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t };
	const panel = factory(tui as never, theme as never, options.keybindings as never, (exit) => calls.exits.push(exit));
	return { panel, items, calls, tui };
}

/**
 * Fullscreen Pi cuts a panel taller than the space it has from the bottom,
 * taking the newest lines of a streaming answer and the hint row with it.
 */
describe("height", () => {
	const long = () => Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n\n");
	const questions = (n: number) => Array.from({ length: n }, (_, i) => `question ${i + 1}`);

	test("leaves Pi its rows however many questions are listed", () => {
		for (const rows of [20, 24, 30, 36, 40, 60]) {
			for (const count of [1, 3, 8]) {
				const { panel } = mount(questions(count), { rows, answer: long });
				expect(panel.render(80).length).toBeLessThanOrEqual(rows - HOST_ROWS);
			}
		}
	});

	test("re-measures when only the terminal height changes", () => {
		const { panel, tui } = mount(questions(3), { rows: 40, answer: long });
		const tall = panel.render(80).length;
		tui.terminal.rows = 24;
		expect(panel.render(80).length).toBeLessThan(tall);
	});
});

describe("clearing the column", () => {
	test("keeps the item being viewed, not whichever one is last", () => {
		const { panel, items, calls } = mount(["old one", "old two", "current"]);
		panel.handleInput?.("["); // page back onto "old two"
		panel.handleInput?.("x");

		expect(calls.cleared).toEqual([1]);
		expect(items.map((i) => i.question)).toEqual(["old two"]);
	});

	test("keeps the live item when that is what is on screen", () => {
		const { panel, items, calls } = mount(["old one", "current"]);
		panel.handleInput?.("x");

		expect(calls.cleared).toEqual([1]);
		expect(items.map((i) => i.question)).toEqual(["current"]);
	});
});

/**
 * Under the Kitty keyboard protocol and xterm's modifyOtherKeys, a plain
 * letter does not arrive as that letter. These are the sequences those two
 * terminals send, and the letter keys have to keep working in them — the hint
 * row advertises them either way.
 */
describe("letter keys under terminal keyboard protocols", () => {
	const kitty = (codepoint: number) => `\x1b[${codepoint}u`;
	const modifyOtherKeys = (codepoint: number) => `\x1b[27;1;${codepoint}~`;

	test("copy fires for the raw byte and for both encodings", () => {
		for (const data of ["c", kitty(99), modifyOtherKeys(99)]) {
			const { panel, calls } = mount(["q"]);
			panel.handleInput?.(data);
			expect(calls.copied).toEqual(["answer to q"]);
		}
	});

	test("clear fires for the raw byte and for both encodings", () => {
		for (const data of ["x", kitty(120), modifyOtherKeys(120)]) {
			const { panel, calls } = mount(["q"]);
			panel.handleInput?.(data);
			expect(calls.cleared).toEqual([0]);
		}
	});

	test("the bracket keys page for the raw byte and for both encodings", () => {
		for (const data of ["[", kitty(91), modifyOtherKeys(91)]) {
			const { panel, items, calls } = mount(["older", "newer"]);
			panel.handleInput?.(data);
			panel.handleInput?.("x");
			expect(calls.cleared).toEqual([0]);
			expect(items.map((i) => i.question)).toEqual(["older"]);
		}
	});
});

describe("Markdown reuse", () => {
	test("reuses one Markdown instance across streaming deltas and skips setText while scrolling", () => {
		let liveText = Array.from({ length: 30 }, (_, i) => `paragraph ${i + 1}`).join("\n\n");
		let onChange: (() => void) | undefined;

		const setTextCalls: Markdown[] = [];
		const renderOutputs: (readonly string[])[] = [];
		const realSetText = Markdown.prototype.setText;
		const realRender = Markdown.prototype.render;
		const realInvalidate = Markdown.prototype.invalidate;
		const invalidateCalls: Markdown[] = [];

		const sSet = spyOn(Markdown.prototype, "setText").mockImplementation(function (this: Markdown, text: string) {
			setTextCalls.push(this);
			return realSetText.call(this, text);
		});
		const sRender = spyOn(Markdown.prototype, "render").mockImplementation(function (this: Markdown, width: number) {
			const out = realRender.call(this, width);
			renderOutputs.push(out);
			return out;
		});
		const sInv = spyOn(Markdown.prototype, "invalidate").mockImplementation(function (this: Markdown) {
			invalidateCalls.push(this);
			return realInvalidate.call(this);
		});

		try {
			const { panel } = mount(["q"], {
				rows: 20,
				answer: () => liveText,
				notice: () => "Fallback notice",
				subscribe: (cb) => {
					onChange = cb;
					return () => {
						onChange = undefined;
					};
				},
			});

			// First render populates notice + answer Markdown instances.
			const first = panel.render(60);
			expect(first.join("\n")).toContain("paragraph 30");
			expect(setTextCalls).toHaveLength(2);
			const answerInstance = setTextCalls[1]!;
			const noticeInstance = setTextCalls[0]!;
			expect(answerInstance).not.toBe(noticeInstance);

			// Streaming update only updates the existing answer Markdown instance.
			liveText += "\n\nparagraph 31";
			onChange?.();
			const afterDelta = panel.render(60);
			expect(afterDelta.join("\n")).toContain("paragraph 31");
			expect(setTextCalls).toHaveLength(3);
			expect(setTextCalls[2]).toBe(answerInstance);

			// Scrolling up/down does not call setText again and never mutates cached Markdown output.
			const snapshotBeforeScroll = [...renderOutputs.at(-1)!];
			panel.handleInput?.("\x1b[A"); // up
			panel.render(60);
			panel.handleInput?.("\x1b[B"); // down
			panel.render(60);
			expect(setTextCalls).toHaveLength(3);
			expect(renderOutputs.at(-1)).toEqual(snapshotBeforeScroll);

			// Panel invalidation propagates to both Markdown instances.
			panel.invalidate?.();
			expect(invalidateCalls).toContain(noticeInstance);
			expect(invalidateCalls).toContain(answerInstance);
		} finally {
			sSet.mockRestore();
			sRender.mockRestore();
			sInv.mockRestore();
		}
	});
});

describe("dynamic hintRow keybindings", () => {
	test("keeps default Chinese hints with default KeybindingsManager or missing keybindings", () => {
		const expected = "Esc 中止  ·  Ctrl+] 收起  ·  ↑↓ 滚动  ·  [ ] 切换  ·  c 复制  ·  x 清历史";
		const withoutManager = mount(["q"]);
		expect(withoutManager.panel.render(100).at(-1)).toBe(expected);

		const withDefault = mount(["q"], { keybindings: new KeybindingsManager(TUI_KEYBINDINGS) });
		expect(withDefault.panel.render(100).at(-1)).toBe(expected);

		const withPartial = mount(["q"], { keybindings: { matches: () => false } });
		expect(withPartial.panel.render(100).at(-1)).toBe(expected);
	});

	test("reflects remapped cancel, scroll, and confirm/submit keys from keybindings", () => {
		const kb = new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.select.cancel": "ctrl+g",
			"tui.select.up": "k",
			"tui.select.down": "j",
			"tui.select.confirm": "ctrl+y",
		});
		const { panel } = mount(["q"], { keybindings: kb });
		expect(panel.render(100).at(-1)).toBe(
			"Ctrl+g 中止  ·  Ctrl+y/Ctrl+] 收起  ·  k/j 滚动  ·  [ ] 切换  ·  c 复制  ·  x 清历史",
		);
	});

	test("falls back to default labels when bindings are explicitly unmapped", () => {
		const kb = new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.select.cancel": [],
			"tui.select.up": [],
			"tui.select.down": [],
			"tui.select.confirm": [],
			"tui.input.submit": [],
		});
		const { panel } = mount(["q"], { keybindings: kb });
		expect(panel.render(100).at(-1)).toBe(
			"Esc 中止  ·  Ctrl+] 收起  ·  ↑↓ 滚动  ·  [ ] 切换  ·  c 复制  ·  x 清历史",
		);
	});

	test("drops trailing hints cleanly on narrow widths without cutting mid-hint", () => {
		const kb = new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.select.cancel": "ctrl+g",
			"tui.select.up": "ctrl+p",
			"tui.select.down": "ctrl+n",
		});
		const { panel } = mount(["q"], { keybindings: kb });
		const row = panel.render(30).at(-1)!;
		expect(row).toBe("Ctrl+g 中止  ·  Ctrl+] 收起");
	});
});
