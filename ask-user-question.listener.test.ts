import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	ScrollView,
	Spacer,
	stripTerminalSequences,
	type Terminal,
	Text,
	TuiAltScreen,
	visibleWidth,
	VStack,
} from "@earendil-works/pi-tui";
import { createMockPi, makeTheme, makeTui } from "@juicesharp/rpiv-test-utils";
import { describe, expect, it, vi } from "vitest";
import { registerAskUserQuestionTool } from "./ask-user-question.js";
import type { QuestionnaireSessionComponent } from "./state/questionnaire-session.js";
import type { QuestionParamsSchema, QuestionnaireResult } from "./tool/types.js";

const params = {
	questions: [{
		header: "Choice",
		question: "Pick one?",
		options: [
			{ label: "Alpha", description: "First option" },
			{ label: "Beta", description: "Second option" },
		],
	}],
};

function register() {
	const { pi, captured } = createMockPi();
	registerAskUserQuestionTool(pi);
	return captured.tools.get("ask_user_question") as unknown as ToolDefinition<typeof QuestionParamsSchema>;
}

type Factory = (
	tui: unknown,
	theme: unknown,
	kb: ReturnType<typeof getKeybindings>,
	done: (result: QuestionnaireResult) => void,
) => QuestionnaireSessionComponent;

// Exercise the actual factory with a host that supports overlays and raw input.
// Neither should be used: the editor dock owns focus and Pi owns scrolling.
async function drive(run: (component: QuestionnaireSessionComponent) => void | Promise<void>, tui: unknown = makeTui()) {
	const onTerminalInput = vi.fn();
	const custom = vi.fn(async (factory: Factory, options?: { overlay?: boolean }) => {
		expect(options?.overlay).not.toBe(true);
		const component = factory(tui, makeTheme(), getKeybindings(), vi.fn());
		await run(component);
		return { answers: [], cancelled: true };
	});
	const ctx = { hasUI: true, mode: "tui", ui: { custom, onTerminalInput } } as unknown as ExtensionContext;
	await register().execute("test", params, undefined, undefined, ctx);
	expect(custom).toHaveBeenCalledOnce();
	expect(onTerminalInput).not.toHaveBeenCalled();
}

function setCollapseKey(collapseKey: string) {
	const dir = join(process.env.HOME!, ".config", "rpiv-ask-user-question");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), JSON.stringify({ collapseKey }));
}

describe("ask_user_question — inline dialog", () => {
	it("keeps the transcript tail above the question and leaves paging and wheel input to Pi", async () => {
		let send!: (data: string) => void;
		const terminal = {
			columns: 80,
			rows: 24,
			start(input: typeof send) {
				send = input;
			},
			stop() {},
			write() {},
			hideCursor() {},
			showCursor() {},
		} as unknown as Terminal;
		const tui = new TuiAltScreen(terminal);
		const output = new Text("earlier output\n".repeat(60) + "LAST LINE", 0, 0);
		const chat = new ScrollView(output, { follow: "end", primary: true });
		await drive(async (component) => {
			// Pi's fullscreen chat viewport: a growing transcript above a fixed input dock.
			tui.setLayoutRoot(new VStack([
				{ component: chat, basis: 0, grow: 1, minSize: 1 },
				component,
				new Spacer(4), // working status, widget and footer
			]));
			tui.setFocus(component);
			tui.start();
			try {
				const frame = () => tui.getScreenLines().map((line) => stripTerminalSequences(line).trim());
				await vi.waitFor(() => expect(frame()).toContain("Pick one?"));
				const tail = frame().indexOf("LAST LINE");
				expect(tail).toBeGreaterThanOrEqual(0);
				expect(tail).toBeLessThan(frame().indexOf("Pick one?"));
				const top = tui.viewportTop;
				const scrollKeys = [["\x1b[5~", "\x1b[6~"], ["\x1b[<64;10;16M", "\x1b[<65;10;16M"]] as const;
				for (const [up, down] of scrollKeys) {
					send(up);
					expect(tui.viewportTop).toBeLessThan(top);
					send(down);
					expect(tui.viewportTop).toBe(top);
				}
				send("\x1d");
				await vi.waitFor(() => expect(frame().some((line) => line.includes("to expand"))).toBe(true));
				expect(frame().indexOf("LAST LINE")).toBeGreaterThan(tail);
				send("\x1d");
				await vi.waitFor(() => expect(frame()).toContain("Pick one?"));
				expect(frame().indexOf("LAST LINE")).toBe(tail);
			} finally {
				tui.stop();
			}
		}, tui);
	});

	it("does not duplicate the active question in the transcript; expanded history retains the arguments", () => {
		const tool = register();
		expect(tool.renderShell).toBe("self");
		const render = (isPartial: boolean, expanded: boolean) => {
			const context = { executionStarted: true, isPartial, expanded };
			return tool.renderCall!(params, makeTheme() as never, context as never).render(40);
		};
		expect(render(true, false)).toEqual([]);
		expect(render(true, true)).toEqual([]);
		expect(render(false, false)).toHaveLength(1);
		expect(render(false, true).join("\n")).toContain("Second option");
	});

	it("toggles only on Kitty keypress, not repeat or release, and clips the collapsed row", async () => {
		await drive((c) => {
			c.handleInput("\x1b[93;5u");
			expect(c.render(120)).toHaveLength(1);
			for (const data of ["\x1b[93;5:2u", "\x1b[93;5:3u"]) {
				c.handleInput(data);
				expect(c.render(120)[0]).toContain("Ctrl+] to expand");
			}
			expect(visibleWidth(c.render(12)[0]!)).toBeLessThanOrEqual(12);
			c.handleInput("\x1b[93;5u");
			expect(c.render(120).length).toBeGreaterThan(1);
		});
	});

	it("honours a configured shortcut in both directions", async () => {
		setCollapseKey("alt+o");
		await drive((c) => {
			c.handleInput("\x1d");
			const expanded = c.render(120);
			expect(expanded.join("\n")).toContain("Alt+O to collapse");
			c.handleInput("\x1bo");
			expect(c.render(120)[0]).toContain("Alt+O to expand");
			c.handleInput("\x1bo");
			expect(c.render(120)).toEqual(expanded);
		});
	});

	it("neither advertises nor captures the shortcut when disabled", async () => {
		setCollapseKey("off");
		await drive((c) => {
			c.handleInput("\x1d");
			const lines = c.render(120);
			expect(lines.length).toBeGreaterThan(1);
			expect(lines.join("\n")).not.toContain("to collapse");
		});
	});
});
