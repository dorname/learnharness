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
// AI 整理桩返回的整理稿正文。
const REFINED_BODY = "Refined body written by the model.";

type NoteRow = {
	id: string;
	title: string;
	body: string;
	folder_id: string | null;
	source: { kind: string; session_id?: string; message_id?: string; session_title?: string; captured_text?: string };
};
type FolderRow = { id: string; name: string; parent_id: string | null };

async function flush(times = 24) {
	for (let index = 0; index < times; index++) await Promise.resolve();
}

// 轮询等待条件成立：用来观察自动保存、加载态这类异步状态。
async function waitFor(predicate: () => boolean, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	return predicate();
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

// 模拟下拉框被用户选中：切换 option 的 selected 属性（浏览器与 linkedom 的共同语义）。
function selectOption(select: HTMLSelectElement, value: string) {
	for (const option of select.querySelectorAll("option")) {
		if (option.value === value) option.setAttribute("selected", "");
		else option.removeAttribute("selected");
	}
}

type Harness = Awaited<ReturnType<typeof setup>>;

/** 起一套真实宿主环境：真实前端 + 真实后端 + 真实插件 UI 宿主。 */
async function setup(options: { autosaveDelayMs?: number } = {}) {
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

	// 推理桩：模型可用性由用例切换；延迟用来观察「Refining…」加载态。
	const inference = {
		available: false,
		delayMs: 0,
		catalog: async () => (inference.available
			? {
				slots: { cheap: { model: { provider: "test", id: "test-model" } } },
				models: [{ provider: "test", id: "test-model", supportedLevels: [] }],
				providers: [{ id: "test", keyPresent: true }],
			}
			: { slots: {}, models: [], providers: [] }),
		complete: async () => {
			if (inference.delayMs) await new Promise(resolve => setTimeout(resolve, inference.delayMs));
			return { content: [{ type: "text", text: REFINED_BODY }], stopReason: "stop" };
		},
	};

	// 写入延迟与写入失败由用例控制，用来观察加载态与失败分支。
	let updateDelay = 0;
	let updateFailure: Error | null = null;

	// 真实后端：写入成功后广播 notes-changed，前端按宿主路径收到通知并后台刷新。
	createBackend({
		manifest: { id: "notes" },
		directory: path.join(dataRoot, "code"),
		dataDirectory: path.join(dataRoot, "data"),
		signal: backendController.signal,
		cleanup() {},
		handle(name: string, handler: (input: unknown) => unknown) {
			const wrapped = name === "notes.update"
				? async (input: unknown) => {
					if (updateDelay) await new Promise(resolve => setTimeout(resolve, updateDelay));
					if (updateFailure) throw updateFailure;
					return handler(input);
				}
				: handler;
			handlers.set(name, wrapped);
			return () => { handlers.delete(name); };
		},
		registerInstructions() { return () => {}; },
		registerTools() { return () => {}; },
		inference,
		events: { emit(topic: string, data?: unknown) { for (const listener of notifications) listener({ pluginId: "notes", topic, data }); } },
	});

	const root = createRoot(dom.document.querySelector("#root")!);
	await act(async () => { root.render(<InteractionLayersProvider><PluginUiHost store={store} /></InteractionLayersProvider>); });
	const { activate } = await import("../plugins/notes/src/main.js");
	activate(plugin, { autosaveDelayMs: options.autosaveDelayMs ?? 2000 });
	const view = views.get("library");
	assert.ok(view, "The notes library view is not registered.");
	const container = dom.document.querySelector<HTMLElement>("#view")!;
	await act(async () => { view.mount(container, new AbortController().signal); });
	await act(async () => { await flush(); });

	const readNotes = async () => (await handlers.get("notes.list")!({}) as { notes: NoteRow[] }).notes;
	const readFolders = async () => (await handlers.get("notes.list")!({}) as { folders: FolderRow[] }).folders;

	return {
		dom, container, handlers, actions, views, runtimeErrors, inference,
		readNotes, readFolders,
		delayUpdate(ms: number) { updateDelay = ms; },
		failUpdate(error: Error | null) { updateFailure = error; },
		async dispose() {
			await act(async () => { activation.abort(); backendController.abort(); root.unmount(); });
			await new Promise(resolve => setTimeout(resolve, 5));
			restoreModalDom();
			for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
			fs.rmSync(dataRoot, { recursive: true, force: true });
		},
	};
}

reported(it, "ST-S01-07", "真实宿主界面：撰写与保存", async () => {
	const h = await setup({ autosaveDelayMs: 40 });
	try {
		const { dom, container } = h;
		const alertText = () => container.querySelector(".nt-library > .nt-error")?.textContent ?? "";
		assert.ok(container.querySelector(".nt-library"), "The notes library view did not mount.");
		assert.equal(alertText(), "", "The library must start without an error message.");

		// 1) 立即新建：直接落一条笔记、进入编辑态并把焦点交给编辑区。
		const newButton = findButton(container, "New note");
		assert.ok(newButton, "The New note button is missing.");
		await act(async () => { newButton!.click(); });
		await act(async () => { await flush(); });
		let notes = await h.readNotes();
		assert.equal(notes.length, 1, "The New note button must create the note right away.");
		assert.equal(notes[0]!.title, "Untitled");
		assert.equal(notes[0]!.body, "");
		const area = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(area, "The immediate new note must open the editor.");
		assert.equal(dom.document.activeElement, area, "The editor must take the focus after an immediate new note.");

		// 2) 输入即进入未保存状态；停顿后自动保存，标题按正文首个非空行补全。
		const draft = "# Fractions\nA half plus a half is one.";
		area!.value = draft;
		area!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		assert.equal(container.querySelector(".nt-save-state")?.textContent, "Unsaved", "Typing must mark the note as unsaved.");
		h.delayUpdate(300);
		await act(async () => { await waitFor(() => container.querySelector(".nt-save-state")?.textContent === "Saving…"); });
		assert.equal(container.querySelector(".nt-save-state")?.textContent, "Saving…", "The autosave must show the saving state.");
		await act(async () => { await waitFor(() => container.querySelector(".nt-save-state")?.textContent === "Saved"); });
		assert.equal(container.querySelector(".nt-save-state")?.textContent, "Saved", "The autosave must end in the saved state.");
		notes = await h.readNotes();
		assert.equal(notes[0]!.body, draft, "The autosave must persist the draft.");
		assert.equal(notes[0]!.title, "Fractions", "The default title must be completed from the first non-empty body line.");
		h.delayUpdate(0);

		// 3) Ctrl/Cmd+S 立即保存并拦截浏览器默认行为。
		const shortcut = keyEvent(dom.window, { key: "s", ctrlKey: true });
		area!.dispatchEvent(shortcut);
		assert.equal(shortcut.defaultPrevented, true, "Ctrl+S must be intercepted by the plugin.");

		// 4) 预览态经真实 mountMarkdown 渲染，切回编辑态仍是同一个编辑区。
		const previewButton = findButton(container, "Preview");
		assert.ok(previewButton, "The Preview button is missing.");
		await act(async () => { previewButton!.click(); });
		await act(async () => { await flush(); });
		assert.equal(container.querySelector(".nt-editor-textarea"), null, "Preview mode must not keep the textarea.");
		const pane = container.querySelector<HTMLElement>(".nt-editor .nt-pane");
		assert.ok(pane, "The preview pane is missing.");
		assert.ok(pane!.textContent?.includes("A half plus a half is one."), "The preview must render the note body through the host markdown renderer.");
		assert.ok(pane!.querySelector("[data-plugin-ui-widget]"), "The preview must use the host markdown widget.");
		const editButton = findButton(container, "Edit");
		assert.ok(editButton, "The Edit button is missing.");
		await act(async () => { editButton!.click(); });
		await act(async () => { await flush(); });

		// 5) 保存失败：草稿不丢、保持未保存状态，编辑区顶部给出 role="alert" 提示。
		h.failUpdate(new Error("Ledger is read-only."));
		const broken = "Draft that must survive the save failure.";
		const failedArea = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(failedArea, "The editor textarea disappeared.");
		failedArea!.value = broken;
		failedArea!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		await act(async () => { await waitFor(() => Boolean(container.querySelector(".nt-editor-error[role='alert']")?.textContent?.trim())); });
		const inlineError = container.querySelector(".nt-editor-error[role='alert']");
		assert.ok(inlineError?.textContent?.includes("Ledger is read-only."), "The editor must show the save failure inline.");
		assert.equal(container.querySelector(".nt-save-state")?.textContent, "Unsaved", "A failed save must keep the unsaved state.");
		assert.equal(container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")!.value, broken, "A failed save must keep the draft.");
		notes = await h.readNotes();
		assert.equal(notes[0]!.body, draft, "A failed save must not change the stored body.");
		h.failUpdate(null);

		// 6) 未保存草稿下后台刷新不丢焦点、不丢草稿，也不重建编辑区。
		const pending = "Unsaved draft that must survive the background refresh.";
		const live = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")!;
		live.value = pending;
		live.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		live.focus();
		assert.equal(dom.document.activeElement, live, "The editor must hold the focus before the background refresh.");
		await act(async () => {
			// 模拟另一个窗口写入：真实后端广播 notes-changed，前端收到通知后后台刷新
			await h.handlers.get("notes.create")!({ title: "Other window", body: "Background write.", source: { kind: "manual" } });
			await flush();
		});
		const after = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(after, "The editor disappeared after the background refresh.");
		assert.equal(after, live, "A background refresh must not rebuild the editor textarea.");
		assert.equal(dom.document.activeElement, after, "A background refresh must not steal the focus.");
		assert.equal(after!.value, pending, "A background refresh must not drop the unsaved draft.");
		assert.equal((await h.readNotes()).length, 2);

		// 7) 反复切换笔记与编辑/预览：宿主挂载的控件数量必须保持稳定，不泄漏。
		// 预览态比编辑态多一个宿主 markdown 控件，因此按模式分别记录基线：
		// 同模式内必须完全相等，切回编辑态必须回到原基线，反复切换不得增长。
		const widgetCount = () => container.querySelectorAll("[data-plugin-ui-widget]").length;
		const editorWidgetCount = () => container.querySelector(".nt-editor")!.querySelectorAll("[data-plugin-ui-widget]").length;
		const editBaseline = { total: widgetCount(), editor: editorWidgetCount() };
		let previewBaseline: { total: number; editor: number } | null = null;
		for (let round = 0; round < 3; round++) {
			for (const title of ["Other window", "Fractions"]) {
				const item = [...container.querySelectorAll<HTMLElement>(".nt-item-title")].find(node => node.textContent?.trim() === title);
				assert.ok(item, `The note row is missing: ${title}`);
				await act(async () => { item!.click(); });
				await act(async () => { await flush(); });
				assert.equal(editorWidgetCount(), editBaseline.editor, "Switching notes must not leak editor widgets.");
				assert.equal(widgetCount(), editBaseline.total, "Switching notes must not leak host widgets.");
			}
			const toPreview = findButton(container, "Preview");
			assert.ok(toPreview, "The Preview button is missing.");
			await act(async () => { toPreview!.click(); });
			await act(async () => { await flush(); });
			assert.equal(container.querySelector(".nt-editor-textarea"), null, "Preview mode must not keep the textarea.");
			previewBaseline ??= { total: widgetCount(), editor: editorWidgetCount() };
			assert.equal(editorWidgetCount(), previewBaseline.editor, "Switching modes must not leak editor widgets.");
			assert.equal(widgetCount(), previewBaseline.total, "Switching modes must not leak host widgets.");
			const toEdit = findButton(container, "Edit");
			assert.ok(toEdit, "The Edit button is missing.");
			await act(async () => { toEdit!.click(); });
			await act(async () => { await flush(); });
			assert.equal(editorWidgetCount(), editBaseline.editor, "Switching back to edit mode must restore the widget baseline.");
			assert.equal(widgetCount(), editBaseline.total, "Switching back to edit mode must restore the widget baseline.");
		}

		// 8) 全程零宿主校验异常：图标按钮、徽标与树都通过宿主强校验。
		assert.equal(alertText(), "", "The library must not report an error.");
		assert.deepEqual(h.runtimeErrors, [], "The host reported plugin UI errors.");
		assert.equal(h.actions.size, 3, "The plugin must register exactly three actions.");
	} finally {
		await h.dispose();
	}
});

reported(it, "ST-S01-08", "真实宿主界面：组织与检索", async () => {
	const h = await setup({ autosaveDelayMs: 40 });
	try {
		const { dom, container } = h;
		const dialogScroll = () => dom.document.querySelector<HTMLElement>("[data-plugin-ui-dialog-scroll]");
		const titles = () => [...container.querySelectorAll<HTMLElement>(".nt-item-title")].map(node => node.textContent?.trim() ?? "");

		// 1) 新建文件夹：对话框带父文件夹下拉。
		const newFolder = findButton(container, "New folder");
		assert.ok(newFolder, "The New folder button is missing.");
		await act(async () => { newFolder!.click(); });
		await act(async () => { await flush(); });
		let dialog = dialogScroll();
		assert.ok(dialog, "The new-folder dialog did not open.");
		const parentSelect = dialog!.querySelector<HTMLSelectElement>("select");
		assert.ok(parentSelect, "The new-folder dialog is missing the parent folder select.");
		assert.equal(parentSelect!.value, "", "The parent folder must default to the root.");
		const nameInput = dialog!.querySelector<HTMLInputElement>("input");
		nameInput!.value = "Algebra";
		const createButton = findButton(dialog!, "Create");
		assert.ok(createButton, "The folder create button is missing.");
		await act(async () => { createButton!.click(); });
		await act(async () => { await flush(); });
		let folders = await h.readFolders();
		assert.equal(folders.length, 1);
		assert.equal(folders[0]!.name, "Algebra");

		// 2) 新建一条笔记，并通过详情区的文件夹下拉归入该文件夹。
		const newNote = findButton(container, "New note");
		assert.ok(newNote, "The New note button is missing.");
		await act(async () => { newNote!.click(); });
		await act(async () => { await flush(); });
		const area = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(area, "The immediate new note must open the editor.");
		area!.value = "Rule of the day";
		area!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		await act(async () => { await waitFor(() => Boolean(container.querySelector(".nt-save-state")?.textContent === "Saved")); });
		const folderSelect = container.querySelector<HTMLSelectElement>(".nt-editor .nt-folder-select");
		assert.ok(folderSelect, "The editor folder select is missing.");
		selectOption(folderSelect!, folders[0]!.id);
		await act(async () => {
			folderSelect!.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
			await flush();
		});
		let notes = await h.readNotes();
		assert.equal(notes[0]!.folder_id, folders[0]!.id, "The folder select must save the note ownership.");

		// 3) 树上的计数是真实笔记数；叶子文件夹没有展开箭头。
		const folderRow = container.querySelector<HTMLElement>("[data-plugin-tree-row='folder:all']")?.parentElement?.parentElement;
		assert.ok(folderRow, "The tree rows are missing.");
		const algebraRow = container.querySelector<HTMLElement>(`[data-plugin-tree-row='folder:${folders[0]!.id}']`);
		assert.ok(algebraRow, "The folder row is missing from the tree.");
		assert.equal(algebraRow!.querySelector("[data-plugin-tree-cell='count']")?.textContent?.trim(), "1", "The folder count must be the real note count.");
		assert.equal(algebraRow!.querySelector("[data-plugin-tree-control='disclosure']"), null, "A leaf folder must not render a disclosure arrow.");

		// 4) 行菜单建子文件夹：父级预填为当前文件夹。
		const menuTrigger = algebraRow!.querySelector<HTMLElement>("button[aria-label='Folder actions for Algebra']");
		assert.ok(menuTrigger, "The folder menu trigger is missing.");
		await act(async () => { menuTrigger!.click(); });
		await act(async () => { await flush(); });
		const subfolderItem = [...dom.document.querySelectorAll<HTMLElement>("[role='menuitem']")].find(node => node.textContent?.trim() === "New subfolder");
		assert.ok(subfolderItem, "The folder menu is missing the new-subfolder item.");
		await act(async () => { subfolderItem!.click(); });
		await act(async () => { await flush(); });
		dialog = dialogScroll();
		assert.ok(dialog, "The new-subfolder dialog did not open.");
		const subParent = dialog!.querySelector<HTMLSelectElement>("select");
		assert.ok(subParent, "The new-subfolder dialog is missing the parent folder select.");
		assert.equal(subParent!.value, folders[0]!.id, "The parent folder must default to the current folder.");
		dialog!.querySelector<HTMLInputElement>("input")!.value = "Circles";
		const createSub = findButton(dialog!, "Create");
		assert.ok(createSub, "The subfolder create button is missing.");
		await act(async () => { createSub!.click(); });
		await act(async () => { await flush(); });
		folders = await h.readFolders();
		assert.equal(folders.length, 2);
		const subfolder = folders.find(folder => folder.name === "Circles");
		assert.ok(subfolder, "The subfolder was not created.");
		assert.equal(subfolder!.parent_id, folders[0]!.id);

		// 5) 父文件夹行有展开箭头，计数含子孙文件夹的笔记。
		const parentRow = container.querySelector<HTMLElement>(`[data-plugin-tree-row='folder:${folders[0]!.id}']`);
		assert.ok(parentRow, "The parent folder row is missing.");
		const disclosure = parentRow!.querySelector("[data-plugin-tree-control='disclosure']");
		assert.ok(disclosure, "A parent folder must render a disclosure arrow.");
		const notesInSub = await h.readNotes();
		assert.equal(notesInSub.length, 1);

		// 6) 选中父文件夹：列表含该文件夹及其子孙文件夹的笔记。
		const folderButton = [...parentRow!.querySelectorAll<HTMLElement>("button")].find(node => node.textContent?.trim() === "Algebra");
		assert.ok(folderButton, "The folder name button is missing.");
		await act(async () => { folderButton!.click(); });
		await act(async () => { await flush(); });
		assert.deepEqual(titles(), ["Rule of the day"], "Selecting a folder must list its notes.");

		// 7) 本地搜索：标题与正文都参与不区分大小写的匹配。
		const search = container.querySelector<HTMLInputElement>(".nt-search");
		assert.ok(search, "The search box is missing.");
		search!.value = "RULE OF";
		search!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		await act(async () => { await flush(); });
		assert.deepEqual(titles(), ["Rule of the day"], "The search must match the title.");
		search!.value = "nothing here";
		search!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		await act(async () => { await flush(); });
		assert.deepEqual(titles(), [], "The search must filter the list.");
		const clear = findButton(container, "Clear filters");
		assert.ok(clear, "The clear-filters button is missing.");
		await act(async () => { clear!.click(); });
		await act(async () => { await flush(); });
		assert.deepEqual(titles(), ["Rule of the day"], "Clearing the filters must restore the list.");

		// 8) 来源筛选：无匹配时给出空态与清空入口。
		const sourceFilter = container.querySelector<HTMLSelectElement>(".nt-source-filter");
		assert.ok(sourceFilter, "The source filter is missing.");
		selectOption(sourceFilter!, "session");
		await act(async () => {
			sourceFilter!.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
			await flush();
		});
		assert.deepEqual(titles(), [], "The source filter must filter the list.");
		assert.ok(findButton(container, "Clear filters"), "The clear-filters button is missing after the source filter.");
		const clearAgain = findButton(container, "Clear filters");
		await act(async () => { clearAgain!.click(); });
		await act(async () => { await flush(); });
		assert.deepEqual(titles(), ["Rule of the day"], "Clearing the source filter must restore the list.");

		// 9) 删除文件夹：笔记完整保留并归入未归类。
		const deleteTrigger = container.querySelector<HTMLElement>(`[data-plugin-tree-row='folder:${folders[0]!.id}'] button[aria-label='Folder actions for Algebra']`);
		assert.ok(deleteTrigger, "The folder menu trigger is missing.");
		await act(async () => { deleteTrigger!.click(); });
		await act(async () => { await flush(); });
		const deleteItem = [...dom.document.querySelectorAll<HTMLElement>("[role='menuitem']")].find(node => node.textContent?.trim() === "Delete folder");
		assert.ok(deleteItem, "The folder menu is missing the delete item.");
		await act(async () => { deleteItem!.click(); });
		await act(async () => { await flush(); });
		dialog = dialogScroll();
		assert.ok(dialog, "The delete-folder dialog did not open.");
		const confirmDelete = findButton(dialog!, "Delete folder");
		assert.ok(confirmDelete, "The delete-folder confirm button is missing.");
		await act(async () => { confirmDelete!.click(); });
		await act(async () => { await flush(); });
		folders = await h.readFolders();
		assert.equal(folders.length, 0, "Deleting a folder must remove it and its descendants.");
		notes = await h.readNotes();
		assert.equal(notes.length, 1, "Deleting a folder must keep its notes.");
		assert.equal(notes[0]!.folder_id, null, "The notes of a deleted folder must become uncategorized.");

		assert.deepEqual(h.runtimeErrors, [], "The host reported plugin UI errors.");
	} finally {
		await h.dispose();
	}
});

reported(it, "ST-S01-09", "真实宿主界面：捕获、AI 整理与导出", async () => {
	const h = await setup({ autosaveDelayMs: 40 });
	try {
		const { dom, container } = h;
		const dialogScroll = () => dom.document.querySelector<HTMLElement>("[data-plugin-ui-dialog-scroll]");

		// 1) 捕获：页面选中文本优先于助手消息正文。
		(dom.window as unknown as { getSelection: () => { toString: () => string } }).getSelection = () => ({
			toString: () => '# Chosen text\nSecond line of the selection.',
		});
		const capture = h.actions.get("capture-note");
		assert.ok(capture, "The capture action is not registered.");
		await act(async () => {
			capture!.run({ surface: "session", placement: "top-bar", view: { sessionId: "sess-1", kind: "teaching", title: "Fractions lesson", transcript: [{ id: "m-1", role: "assistant", parts: [{ type: "text", text: "assistant body" }] }] } } as never);
			await flush();
		});
		let dialog = dialogScroll();
		assert.ok(dialog, "The capture dialog did not open.");
		const excerpt = dialog!.querySelector<HTMLTextAreaElement>("textarea");
		const titleInput = dialog!.querySelector<HTMLInputElement>("input");
		assert.ok(excerpt && titleInput, "The capture dialog is missing its fields.");
		assert.equal(excerpt!.value, "# Chosen text\nSecond line of the selection.", "The page selection must win over the assistant message.");
		assert.equal(titleInput!.value, "Chosen text", "The default title must be the first line of the selection.");
		const captureFolder = dialog!.querySelector<HTMLSelectElement>("select");
		assert.ok(captureFolder, "The capture dialog is missing the target folder select.");
		await act(async () => { findButton(dialog!, "Save note")!.click(); });
		await act(async () => { await flush(); });
		let notes = await h.readNotes();
		assert.equal(notes.length, 1);
		assert.equal(notes[0]!.source.kind, "session");
		assert.equal(notes[0]!.source.session_title, "Fractions lesson");
		assert.equal(notes[0]!.source.captured_text, "# Chosen text\nSecond line of the selection.");

		// 2) 溯源与归属栏：来源徽标、会话标题与捕获引文摘录都在详情区。
		const meta = container.querySelector<HTMLElement>(".nt-editor .nt-meta");
		assert.ok(meta, "The provenance bar is missing.");
		assert.ok(meta!.textContent?.includes("Fractions lesson"), "The provenance bar must show the session title.");
		assert.ok(meta!.textContent?.includes("# Chosen text"), "The provenance bar must show the captured excerpt.");
		assert.ok(meta!.querySelector("[data-plugin-ui-widget]"), "The provenance bar must use the host badge widget.");

		// 3) AI 整理：加载态防重入，对照弹窗用宿主 mountMarkdown 渲染原文与整理稿。
		const editButton = findButton(container, "Edit");
		assert.ok(editButton, "The Edit button is missing.");
		await act(async () => { editButton!.click(); });
		await act(async () => { await flush(); });
		h.inference.available = true;
		h.inference.delayMs = 200;
		const refine = findButton(container, "Refine with AI");
		assert.ok(refine, "The Refine button is missing.");
		await act(async () => { refine!.click(); });
		await act(async () => { await flush(); });
		assert.equal(findButton(container, "Refining…") !== undefined, true, "The refine button must show the loading state.");
		await act(async () => { await waitFor(() => Boolean(dialogScroll())); });
		dialog = dialogScroll();
		assert.ok(dialog, "The refine dialog did not open.");
		assert.ok(dialog!.textContent?.includes("Original"), "The compare dialog must show the original text.");
		assert.ok(dialog!.textContent?.includes("Refined"), "The compare dialog must show the refined text.");
		assert.ok(dialog!.textContent?.includes(REFINED_BODY), "The compare dialog must render the refined body.");
		assert.ok(dialog!.querySelector("[data-plugin-ui-widget]"), "The compare dialog must use the host markdown widget.");
		const cancel = findButton(dialog!, "Cancel");
		assert.ok(cancel, "The compare dialog is missing the cancel button.");
		await act(async () => { cancel!.click(); });
		await act(async () => { await flush(); });
		notes = await h.readNotes();
		assert.equal(notes[0]!.body, "# Chosen text\nSecond line of the selection.", "Cancelling the compare dialog must not change the body.");

		// 4) 再次整理并应用：正文落库，编辑区草稿与保存状态同步。
		h.inference.delayMs = 0;
		const refineAgain = findButton(container, "Refine with AI");
		assert.ok(refineAgain, "The Refine button is missing.");
		await act(async () => { refineAgain!.click(); });
		await act(async () => { await waitFor(() => Boolean(dialogScroll())); });
		dialog = dialogScroll();
		assert.ok(dialog, "The refine dialog did not open.");
		const apply = findButton(dialog!, "Apply");
		assert.ok(apply, "The compare dialog is missing the apply button.");
		await act(async () => { apply!.click(); });
		await act(async () => { await flush(); });
		notes = await h.readNotes();
		assert.equal(notes[0]!.body, REFINED_BODY, "Applying the refined body must persist it.");
		assert.equal(container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")?.value, REFINED_BODY, "The editor draft must follow the refined body.");
		assert.equal(container.querySelector(".nt-save-state")?.textContent, "Saved", "Applying the refined body must end in the saved state.");

		// 5) 模型不可用：编辑区顶部给出诚实错误，正文不变。
		h.inference.available = false;
		const refineBroken = findButton(container, "Refine with AI");
		assert.ok(refineBroken, "The Refine button is missing.");
		await act(async () => { refineBroken!.click(); });
		await act(async () => { await waitFor(() => Boolean(container.querySelector(".nt-editor-error[role='alert']")?.textContent?.trim())); });
		const inlineError = container.querySelector(".nt-editor-error[role='alert']");
		assert.ok(inlineError?.textContent?.includes("No model is configured"), "The editor must report the unavailable model honestly.");
		notes = await h.readNotes();
		assert.equal(notes[0]!.body, REFINED_BODY, "A failed refine must not change the body.");

		// 6) 导出：对话框给出完整落盘路径、下载按钮与宿主图谱引导。
		const exportButton = findButton(container, "Export md");
		assert.ok(exportButton, "The Export md button is missing.");
		const downloads: string[] = [];
		const originalCreate = URL.createObjectURL;
		const originalRevoke = URL.revokeObjectURL;
		URL.createObjectURL = () => { downloads.push("created"); return "blob:notes-test"; };
		URL.revokeObjectURL = () => { downloads.push("revoked"); };
		try {
			await act(async () => { exportButton!.click(); });
			await act(async () => { await waitFor(() => Boolean(dialogScroll())); });
			dialog = dialogScroll();
			assert.ok(dialog, "The export dialog did not open.");
			const path = container.ownerDocument.querySelector(".nt-path")?.textContent?.trim() ?? "";
			assert.ok(path.length > 0, "The export dialog must show the stored path.");
			assert.ok(dialog!.textContent?.includes(path), "The export dialog must show the stored path.");
			assert.ok(dialog!.textContent?.includes("Graph → Extract files…"), "The export dialog must show the graph import guidance.");
			const download = findButton(dialog!, "Download .md");
			assert.ok(download, "The export dialog is missing the download button.");
			await act(async () => { download!.click(); });
			await act(async () => { await flush(); });
			assert.ok(downloads.includes("created"), "The download button must trigger a browser download.");
		} finally {
			URL.createObjectURL = originalCreate;
			URL.revokeObjectURL = originalRevoke;
		}

		assert.deepEqual(h.runtimeErrors, [], "The host reported plugin UI errors.");
	} finally {
		await h.dispose();
	}
});
