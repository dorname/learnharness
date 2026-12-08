import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { createRequire } from "node:module";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { createPluginUiStore, PluginUiHost } from "../components/plugin-ui-host.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { installModalDom } from "./modal-dom.ts";
import { preparePluginShortcut } from "../src/core/plugin-shortcuts.ts";
import type { PluginAction, PluginView } from "../src/core/plugins.ts";

const require = createRequire(import.meta.url);
// OpenLogos 上报器：与插件包内用例共用同一份结果文件（logos/resources/verify/test-results.jsonl）
const { reported } = require("../plugins/notes/tests/reporter.cjs") as {
	reported: (test: typeof it, id: string, name: string, fn: () => Promise<void>) => void;
};
// 真实插件后端：直接加载源码，前端操作打到真实账本上
const { createBackend } = require("../plugins/notes/src/backend.cjs") as {
	createBackend: (ctx: unknown) => unknown;
};

// 宿主徽标校验依赖 CSS.supports；Node 环境没有 CSS 对象，这里补一个最小实现。
const NOTE_COLORS = ["#64748b", "#2563eb", "#7c3aed"];

type NoteRow = { id: string; title: string; body: string };

async function flush(times = 24) {
	for (let index = 0; index < times; index++) await Promise.resolve();
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
	return [...root.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === text);
}

function keyEvent(window: { Event: typeof Event }, init: { key: string; ctrlKey?: boolean; metaKey?: boolean }) {
	// linkedom 没有 KeyboardEvent，用普通 Event 补齐键盘属性即可覆盖插件的处理路径。
	const event = new window.Event("keydown", { bubbles: true, cancelable: true }) as Event & { key: string; ctrlKey: boolean; metaKey: boolean };
	event.key = init.key;
	event.ctrlKey = !!init.ctrlKey;
	event.metaKey = !!init.metaKey;
	return event;
}

reported(it, "ST-S01-07", "真实宿主界面：撰写与保存", async () => {
	const dom = parseHTML("<html><body><div id='root'></div><div id='view'></div></body></html>");
	const globals = {
		window: dom.window, self: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element, Node: dom.window.Node, HTMLInputElement: dom.window.HTMLInputElement,
		HTMLTextAreaElement: dom.window.HTMLTextAreaElement, IS_REACT_ACT_ENVIRONMENT: true,
		CSS: {
			supports(property: string, value: string) {
				if (property === "color") return NOTE_COLORS.includes(value);
				return property === "background-color" && NOTE_COLORS.some(color => value === `color-mix(in oklab, ${color} 15%, transparent)`);
			},
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restoreModalDom = installModalDom(dom);

	const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "notes-ui-"));
	const activation = new AbortController(), backendController = new AbortController();
	const handlers = new Map<string, (input: unknown) => unknown>();
	const notifications = new Set<(event: { pluginId: string; topic: string; data?: unknown }) => void>();
	const runtimeErrors: unknown[] = [];
	const store = createPluginUiStore();
	const ui = store.createUi({ signal: activation.signal, onError: error => { runtimeErrors.push(error); } });
	const views = new Map<string, PluginView>(), actions = new Map<string, PluginAction>();

	// 前端上下文：调用直连真实后端操作，快捷键走宿主的真实校验。
	const plugin = {
		signal: activation.signal,
		manifest: { id: "notes" },
		cleanup() {},
		registerView(view: PluginView) { views.set(view.id, view); return () => { views.delete(view.id); }; },
		registerAction(action: PluginAction) {
			if (action.shortcut) preparePluginShortcut(action.shortcut);
			actions.set(action.id, action);
			return () => { actions.delete(action.id); };
		},
		placeAction() { return () => {}; },
		onNotification(listener: (event: { pluginId: string; topic: string; data?: unknown }) => void) {
			notifications.add(listener);
			return () => { notifications.delete(listener); };
		},
		onResync() { return () => {}; },
		onAppEvent() { return () => {}; },
		app: { openView() {} },
		async call(operation: string, input?: unknown) {
			const handler = handlers.get(operation);
			if (!handler) throw new Error(`Unknown operation: ${operation}`);
			return handler(input);
		},
		ui,
	};

	// 真实后端：写入成功后广播 notes-changed，前端按宿主路径收到通知并后台刷新。
	createBackend({
		manifest: { id: "notes" },
		directory: path.join(dataRoot, "code"),
		dataDirectory: path.join(dataRoot, "data"),
		signal: backendController.signal,
		cleanup() {},
		handle(name: string, handler: (input: unknown) => unknown) { handlers.set(name, handler); return () => { handlers.delete(name); }; },
		registerInstructions() { return () => {}; },
		registerTools() { return () => {}; },
		inference: { catalog: async () => ({ slots: {}, models: [], providers: [] }), complete: async () => { throw new Error("no model"); } },
		events: { emit(topic: string, data?: unknown) { for (const listener of notifications) listener({ pluginId: "notes", topic, data }); } },
	});

	const root = createRoot(dom.document.querySelector("#root")!);
	const readNotes = async () => {
		const listed = await handlers.get("notes.list")!({}) as { notes: NoteRow[] };
		return listed.notes;
	};
	try {
		await act(async () => { root.render(<InteractionLayersProvider><PluginUiHost store={store} /></InteractionLayersProvider>); });
		const { activate } = await import("../plugins/notes/src/main.js");
		activate(plugin);
		const view = views.get("library");
		assert.ok(view, "The notes library view is not registered.");
		const container = dom.document.querySelector<HTMLElement>("#view")!;
		await act(async () => { view.mount(container, new AbortController().signal); });
		await act(async () => { await flush(); });

		const alertText = () => container.querySelector(".nt-library > .nt-error")?.textContent ?? "";
		assert.ok(container.querySelector(".nt-library"), "The notes library view did not mount.");
		assert.equal(alertText(), "", "The library must start without an error message.");

		// 1) 通过真实宿主对话框新建一条笔记
		const newButton = findButton(container, "New note");
		assert.ok(newButton, "The New note button is missing.");
		await act(async () => { newButton!.click(); });
		await act(async () => { await flush(); });
		const dialog = dom.document.querySelector<HTMLElement>("[data-plugin-ui-dialog-scroll]");
		assert.ok(dialog, "The new-note dialog did not open.");
		const titleInput = dialog!.querySelector<HTMLInputElement>("input");
		const bodyInput = dialog!.querySelector<HTMLTextAreaElement>("textarea");
		assert.ok(titleInput && bodyInput, "The new-note dialog is missing its fields.");
		titleInput!.value = "Fractions";
		bodyInput!.value = "A half plus a half is one.";
		const dialogSave = findButton(dialog!, "Save note");
		assert.ok(dialogSave, "The dialog save button is missing.");
		await act(async () => { dialogSave!.click(); });
		await act(async () => { await flush(); });
		const created = await readNotes();
		assert.equal(created.length, 1);
		assert.equal(created[0]!.title, "Fractions");
		assert.equal(created[0]!.body, "A half plus a half is one.");
		assert.equal(alertText(), "");

		// 2) 选中笔记并切到编辑态：编辑区是插件自有的 textarea
		const itemTitle = container.querySelector<HTMLElement>(".nt-item-title");
		assert.ok(itemTitle, "The note row is missing from the list.");
		await act(async () => { itemTitle!.click(); });
		await act(async () => { await flush(); });
		const editButton = findButton(container, "Edit");
		assert.ok(editButton, "The Edit button is missing.");
		await act(async () => { editButton!.click(); });
		await act(async () => { await flush(); });
		const area = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(area, "The plugin-owned editor textarea is missing.");
		assert.equal(area!.getAttribute("aria-label"), "Note body");

		// 3) 输入草稿；Enter 正常换行，不被任何提交逻辑拦截
		const draft = "A half plus a half is one.\nTwo halves make a whole.";
		area!.value = draft;
		area!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		const enter = keyEvent(dom.window, { key: "Enter" });
		area!.dispatchEvent(enter);
		assert.equal(enter.defaultPrevented, false, "Enter must insert a newline instead of submitting the note.");

		// 4) Ctrl/Cmd+S 即时保存并落库
		const shortcut = keyEvent(dom.window, { key: "s", ctrlKey: true });
		area!.dispatchEvent(shortcut);
		assert.equal(shortcut.defaultPrevented, true, "Ctrl+S must be intercepted by the plugin.");
		await act(async () => { await flush(); });
		const afterShortcut = await readNotes();
		assert.equal(afterShortcut[0]!.body, draft, "Ctrl+S must persist the draft.");

		// 5)「Save」按钮同样落库
		const longer = `${draft}\nThree thirds make one.`;
		area!.value = longer;
		area!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		const saveButton = findButton(container, "Save");
		assert.ok(saveButton, "The Save button is missing.");
		await act(async () => { saveButton!.click(); });
		await act(async () => { await flush(); });
		const afterSave = await readNotes();
		assert.equal(afterSave[0]!.body, longer, "The Save button must persist the draft.");

		// 6) 后台刷新（notes-changed）不得重建编辑区，也不得丢焦点与草稿
		area!.focus();
		assert.equal(dom.document.activeElement, area, "The editor must hold the focus before the background refresh.");
		const before = area!;
		await act(async () => {
			// 模拟另一个窗口写入：真实后端广播 notes-changed，前端收到通知后后台刷新
			await handlers.get("notes.create")!({ title: "Other window", body: "Background write.", source: { kind: "manual" } });
			await flush();
		});
		const after = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(after, "The editor disappeared after the background refresh.");
		assert.equal(after, before, "A background refresh must not rebuild the editor textarea.");
		assert.equal(dom.document.activeElement, after, "A background refresh must not steal the focus.");
		assert.equal(after!.value, longer, "A background refresh must not drop the unsaved draft.");
		assert.equal((await readNotes()).length, 2);

		// 7) 切换预览经真实 mountMarkdown 渲染
		const previewButton = findButton(container, "Preview");
		assert.ok(previewButton, "The Preview button is missing.");
		await act(async () => { previewButton!.click(); });
		await act(async () => { await flush(); });
		assert.equal(container.querySelector(".nt-editor-textarea"), null, "Preview mode must not keep the textarea.");
		const pane = container.querySelector<HTMLElement>(".nt-editor .nt-pane");
		assert.ok(pane, "The preview pane is missing.");
		assert.ok(pane!.textContent?.includes("Two halves make a whole."), "The preview must render the note body through the host markdown renderer.");
		assert.ok(pane!.querySelector("[data-plugin-ui-widget]"), "The preview must use the host markdown widget.");

		// 8) 全程零宿主校验异常：图标按钮、徽标与树都通过宿主强校验
		assert.equal(alertText(), "", "The library must not report an error.");
		assert.deepEqual(runtimeErrors, [], "The host reported plugin UI errors.");
		assert.equal(actions.size, 3, "The plugin must register exactly three actions.");
	} finally {
		await act(async () => { activation.abort(); backendController.abort(); root.unmount(); });
		await new Promise(resolve => setTimeout(resolve, 5));
		restoreModalDom();
		for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
		fs.rmSync(dataRoot, { recursive: true, force: true });
	}
});
