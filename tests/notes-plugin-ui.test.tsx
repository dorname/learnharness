import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { createPluginUiStore, PluginUiHost } from "../components/plugin-ui-host.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { installModalDom } from "./modal-dom.ts";
import { preparePluginShortcut } from "../src/core/plugin-shortcuts.ts";
import type { PluginAction, PluginView } from "../src/core/plugins.ts";
import { notesPluginRoot, notesPluginUnavailable, reported as reportCase } from "./notes-build.ts";

const require = createRequire(import.meta.url);
// OpenLogos 上报器：与插件包内用例共用同一份结果文件（logos/resources/verify/test-results.jsonl）。
// Notes 插件已迁出本仓库，测试从它的源码仓库加载后端、前端入口与样式表；找不到时每个用例登记为跳过并写明原因。
const reported = reportCase as unknown as (test: typeof it, id: string, name: string, fn: () => Promise<void>) => void;
// 插件源码入口：都在插件仓库的 src/ 下；仓库不可用时取用即抛错（此时用例已被登记为跳过，不会走到这里）。
function pluginSource(...segments: string[]): string {
	if (!notesPluginRoot) throw new Error(notesPluginUnavailable ?? "Notes plugin checkout not found.");
	return path.join(notesPluginRoot, "src", ...segments);
}
// 真实插件后端：直接加载源码，前端操作打到真实账本上
const { createBackend } = (notesPluginRoot ? require(pluginSource("backend.cjs")) : {}) as {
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
	// 账本里的最后写入时间：用来识别「无改动却写了冗余账本行」。
	updated_at: string;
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

// linkedom 的 DOM 节点带着双向引用，React 渲染后又挂着 Fiber：
// node:assert 比较失败时会对它们做 util.inspect，可能吃爆内存（14.3GB OOM SIGKILL）。
// 节点身份断言一律走 assertSameNode / assertDifferentNode：只输出精简描述，不碰节点本身。
function describeNode(node: unknown): string {
	if (!node || typeof node !== "object") return String(node);
	const element = node as { tagName?: unknown; id?: unknown; className?: unknown };
	const tag = typeof element.tagName === "string" ? element.tagName.toLowerCase() : "node";
	const id = typeof element.id === "string" && element.id ? `#${element.id}` : "";
	const className = typeof element.className === "string" && element.className.trim()
		? `.${element.className.trim().split(/\s+/).join(".")}`
		: "";
	return `${tag}${id}${className}`;
}

function assertSameNode(actual: unknown, expected: unknown, message: string) {
	assert.ok(actual === expected, `${message} (actual=${describeNode(actual)}, expected=${describeNode(expected)})`);
}

function assertDifferentNode(actual: unknown, other: unknown, message: string) {
	assert.ok(actual !== other, `${message} (both=${describeNode(actual)})`);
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
async function setup(options: { autosaveDelayMs?: number; sessions?: string[] } = {}) {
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

	// 宿主导航调用序列：插件的「Save & open in Notes」与「Open session」都要经它跳转。
	const navCalls = { openView: [] as string[], openSession: [] as string[] };
	// 来源会话是否存在：用例可配置，缺失时 getSession 返回 null（会话已删除）。
	const knownSessions = new Set(options.sessions ?? []);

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
		app: {
			openView(id: string) { navCalls.openView.push(id); },
			openSession(id: string) { navCalls.openSession.push(id); },
		},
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
	let createFailure: Error | null = null;
	// 写入次数统计：用来识别「冗余保存」（例如标题带首尾空格导致的重复落库）。
	let updateCalls = 0;

	// 真实后端：写入成功后广播 notes-changed，前端按宿主路径收到通知后后台刷新。
	createBackend({
		manifest: { id: "notes" },
		directory: path.join(dataRoot, "code"),
		dataDirectory: path.join(dataRoot, "data"),
		signal: backendController.signal,
		cleanup() {},
		handle(name: string, handler: (input: unknown) => unknown) {
			const wrapped = name === "notes.update"
				? async (input: unknown) => {
					updateCalls += 1;
					if (updateDelay) await new Promise(resolve => setTimeout(resolve, updateDelay));
					if (updateFailure) throw updateFailure;
					return handler(input);
				}
				: name === "notes.create"
					? async (input: unknown) => {
						if (createFailure) throw createFailure;
						return handler(input);
					}
					: handler;
			handlers.set(name, wrapped);
			return () => { handlers.delete(name); };
		},
		registerInstructions() { return () => {}; },
		registerTools() { return () => {}; },
		inference,
		// 学习上下文只存在于后端上下文（与真实宿主 PluginBackendContext 一致）：
		// 前端没有 learning，会话存在性经 notes.session.exists 只读 RPC 查询。
		learning: {
			getSession(id: string) { return knownSessions.has(id) ? { id, title: `Session ${id}` } : null; },
		},
		events: { emit(topic: string, data?: unknown) { for (const listener of notifications) listener({ pluginId: "notes", topic, data }); } },
	});

	const root = createRoot(dom.document.querySelector("#root")!);
	await act(async () => { root.render(<InteractionLayersProvider><PluginUiHost store={store} /></InteractionLayersProvider>); });
	const { activate } = await import(pathToFileURL(pluginSource("main.js")).href);
	activate(plugin, { autosaveDelayMs: options.autosaveDelayMs ?? 2000 });
	const view = views.get("library");
	assert.ok(view, "The notes library view is not registered.");
	const container = dom.document.querySelector<HTMLElement>("#view")!;
	await act(async () => { view.mount(container, new AbortController().signal); });
	await act(async () => { await flush(); });

	const readNotes = async () => (await handlers.get("notes.list")!({}) as { notes: NoteRow[] }).notes;
	const readFolders = async () => (await handlers.get("notes.list")!({}) as { folders: FolderRow[] }).folders;

	return {
		dom, container, handlers, actions, views, runtimeErrors, inference, navCalls, knownSessions,
		readNotes, readFolders,
		delayUpdate(ms: number) { updateDelay = ms; },
		failUpdate(error: Error | null) { updateFailure = error; },
		failCreate(error: Error | null) { createFailure = error; },
		updateCalls() { return updateCalls; },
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
		assertSameNode(dom.document.activeElement, area, "The editor must take the focus after an immediate new note.");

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
		assertSameNode(dom.document.activeElement, live, "The editor must hold the focus before the background refresh.");
		await act(async () => {
			// 模拟另一个窗口写入：真实后端广播 notes-changed，前端收到通知后后台刷新
			await h.handlers.get("notes.create")!({ title: "Other window", body: "Background write.", source: { kind: "manual" } });
			await flush();
		});
		const after = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(after, "The editor disappeared after the background refresh.");
		assertSameNode(after, live, "A background refresh must not rebuild the editor textarea.");
		assertSameNode(dom.document.activeElement, after, "A background refresh must not steal the focus.");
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

		// 9) 草稿安全：离开当前笔记前草稿必须落库；仍是空的笔记离开后自动清理。
		const h2 = await setup({ autosaveDelayMs: 60000 });
		try {
			const c2 = h2.container;
			const newBtn2 = findButton(c2, "New note");
			assert.ok(newBtn2, "The New note button is missing.");
			await act(async () => { newBtn2!.click(); });
			await act(async () => { await flush(); });
			const area2 = c2.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
			assert.ok(area2, "The immediate new note must open the editor.");
			area2!.value = "draft kept in memory";
			area2!.dispatchEvent(new h2.dom.window.Event("input", { bubbles: true }));
			assert.equal(c2.querySelector(".nt-save-state")?.textContent, "Unsaved", "The draft must be marked unsaved.");

			// 9a) 点击「New note」离开：旧草稿必须先落库。
			await act(async () => { newBtn2!.click(); });
			await act(async () => { await flush(); });
			let notes2 = await h2.readNotes();
			assert.equal(notes2.length, 2, "Leaving the note must create the next note.");
			assert.ok(notes2.some(note => note.body === "draft kept in memory"), "Leaving via New note must persist the draft first.");

			// 9b) 触发 new-note 动作离开：同样走统一的离开入口。
			const area3 = c2.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
			assert.ok(area3, "The editor textarea is missing.");
			area3!.value = "second draft";
			area3!.dispatchEvent(new h2.dom.window.Event("input", { bubbles: true }));
			const newAction = h2.actions.get("new-note");
			assert.ok(newAction, "The new-note action is not registered.");
			await act(async () => { (newAction as { run: (input?: unknown) => void }).run({}); await flush(); });
			notes2 = await h2.readNotes();
			assert.ok(notes2.some(note => note.body === "second draft"), "The new-note action must persist the draft before creating a note.");

			// 9c) 点击树上的文件夹离开：草稿同样先落库。
			const newFolder2 = findButton(c2, "New folder");
			assert.ok(newFolder2, "The New folder button is missing.");
			await act(async () => { newFolder2!.click(); });
			await act(async () => { await flush(); });
			const folderDialog2 = h2.dom.document.querySelector<HTMLElement>("[data-plugin-ui-dialog-scroll]");
			assert.ok(folderDialog2, "The new-folder dialog did not open.");
			folderDialog2!.querySelector<HTMLInputElement>("input")!.value = "Drafts";
			await act(async () => { findButton(folderDialog2!, "Create")!.click(); await flush(); });
			const area4 = c2.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
			assert.ok(area4, "The editor textarea is missing.");
			area4!.value = "third draft";
			area4!.dispatchEvent(new h2.dom.window.Event("input", { bubbles: true }));
			const folderRow2 = c2.querySelector<HTMLElement>("[data-plugin-tree-row^='folder:']");
			assert.ok(folderRow2, "The folder rows are missing.");
			const folderButton2 = [...c2.querySelectorAll<HTMLElement>("[data-plugin-tree-row] button")]
				.find(node => node.textContent?.trim() === "Drafts");
			assert.ok(folderButton2, "The folder name button is missing.");
			await act(async () => { folderButton2!.click(); await flush(); });
			notes2 = await h2.readNotes();
			assert.ok(notes2.some(note => note.body === "third draft"), "Leaving via a tree folder must persist the draft.");

			// 9d) 点击「All notes」离开：草稿同样先落库。
			await act(async () => { newBtn2!.click(); await flush(); });
			const area5 = c2.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
			assert.ok(area5, "The editor textarea is missing.");
			area5!.value = "fourth draft";
			area5!.dispatchEvent(new h2.dom.window.Event("input", { bubbles: true }));
			const allRow2 = c2.querySelector<HTMLElement>("[data-plugin-tree-row='folder:all']");
			assert.ok(allRow2, "The All notes tree row is missing.");
			const allButton2 = [...allRow2!.querySelectorAll<HTMLElement>("button")].find(node => node.textContent?.trim() === "All notes");
			assert.ok(allButton2, "The All notes button is missing.");
			await act(async () => { allButton2!.click(); await flush(); });
			notes2 = await h2.readNotes();
			assert.ok(notes2.some(note => note.body === "fourth draft"), "Leaving via All notes must persist the draft.");

			// 9e) 新建后不输入直接离开：仍为空的笔记被自动清理；有内容的笔记保留。
			await act(async () => { newBtn2!.click(); await flush(); });
			notes2 = await h2.readNotes();
			const emptyCount = notes2.filter(note => note.body.trim() === "" && note.title === "Untitled").length;
			assert.equal(emptyCount, 1, "The new note must exist before leaving it.");
			const allRow3 = c2.querySelector<HTMLElement>("[data-plugin-tree-row='folder:all']");
			assert.ok(allRow3, "The All notes tree row is missing.");
			const allButton3 = [...allRow3!.querySelectorAll<HTMLElement>("button")].find(node => node.textContent?.trim() === "All notes");
			assert.ok(allButton3, "The All notes button is missing.");
			await act(async () => { allButton3!.click(); await flush(); });
			notes2 = await h2.readNotes();
			assert.equal(notes2.filter(note => note.body.trim() === "" && note.title === "Untitled").length, 0, "An untouched empty note must be removed on leave.");
			assert.equal(notes2.length, 4, "The notes with content must be kept.");
			assert.ok(notes2.some(note => note.body === "draft kept in memory"), "The kept drafts must stay in the ledger.");
			assert.deepEqual(h2.runtimeErrors, [], "The host reported plugin UI errors.");
		} finally {
			await h2.dispose();
		}

		// 10) 写入失败阻止切换：草稿保留、提示可见、解除失败后保存成功。
		const h3 = await setup({ autosaveDelayMs: 60000 });
		try {
			const c3 = h3.container;
			const newBtn3 = findButton(c3, "New note");
			assert.ok(newBtn3, "The New note button is missing.");
			await act(async () => { newBtn3!.click(); await flush(); });
			const body3 = c3.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")!;
			body3.value = "first body";
			body3.dispatchEvent(new h3.dom.window.Event("input", { bubbles: true }));
			await act(async () => { newBtn3!.click(); await flush(); });
			const body4 = c3.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")!;
			body4.value = "second body";
			body4.dispatchEvent(new h3.dom.window.Event("input", { bubbles: true }));
			await act(async () => { findButton(c3, "Save")!.click(); await flush(); });
			assert.equal((await h3.readNotes()).length, 2, "Both notes must exist.");

			// 回到第一条笔记，写入未保存草稿。
			const row3 = [...c3.querySelectorAll<HTMLElement>(".nt-item-title")].find(node => node.textContent?.trim() === "first body");
			assert.ok(row3, "The note row is missing.");
			await act(async () => { row3!.click(); await flush(); });
			const draft3 = c3.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")!;
			draft3.value = "unsaved draft must stay";
			draft3.dispatchEvent(new h3.dom.window.Event("input", { bubbles: true }));

			// 注入写入失败后点击另一条笔记：切换必须被阻止。
			h3.failUpdate(new Error("Ledger is read-only."));
			const other3 = [...c3.querySelectorAll<HTMLElement>(".nt-item-title")].find(node => node.textContent?.trim() === "second body");
			assert.ok(other3, "The other note row is missing.");
			await act(async () => { other3!.click(); await flush(); });
			assert.equal(c3.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")?.value, "unsaved draft must stay", "A failed save must keep the draft and block the switch.");
			assert.ok(c3.querySelector(".nt-editor-error[role='alert']")?.textContent?.includes("Ledger is read-only."), "The editor must report the failure inline.");
			assert.ok(c3.querySelector(".nt-item-selected")?.textContent?.includes("first body"), "The selected note must not change when the save fails.");

			// 解除失败注入后保存成功：提示消失、草稿落库。
			h3.failUpdate(null);
			await act(async () => { findButton(c3, "Save")!.click(); await flush(); });
			assert.equal(c3.querySelector(".nt-editor-error[role='alert']")?.textContent?.trim(), "", "A successful save must clear the inline error.");
			const saved3 = await h3.readNotes();
			assert.equal(saved3.find(note => note.body === "unsaved draft must stay") !== undefined, true, "The retry must persist the draft.");
			assert.deepEqual(h3.runtimeErrors, [], "The host reported plugin UI errors.");
		} finally {
			await h3.dispose();
		}

		// 11) 写入期间继续输入：不得误显「Saved」，最新输入最终落库。
		const h4 = await setup({ autosaveDelayMs: 40 });
		try {
			const c4 = h4.container;
			const newBtn4 = findButton(c4, "New note");
			assert.ok(newBtn4, "The New note button is missing.");
			await act(async () => { newBtn4!.click(); await flush(); });
			const area4 = c4.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")!;
			area4.value = "a";
			area4.dispatchEvent(new h4.dom.window.Event("input", { bubbles: true }));
			h4.delayUpdate(250);
			await act(async () => { await waitFor(() => c4.querySelector(".nt-save-state")?.textContent === "Saving…"); });
			assert.equal(c4.querySelector(".nt-save-state")?.textContent, "Saving…", "The autosave must show the saving state.");
			// 写入期间继续输入
			area4.value = "ab";
			area4.dispatchEvent(new h4.dom.window.Event("input", { bubbles: true }));
			assert.notEqual(c4.querySelector(".nt-save-state")?.textContent, "Saved", "A pending write must never show the saved state.");
			await act(async () => { await waitFor(() => c4.querySelector(".nt-save-state")?.textContent === "Saved"); });
			assert.equal(c4.querySelector(".nt-save-state")?.textContent, "Saved", "The autosave must end in the saved state.");
			const notes4 = await h4.readNotes();
			assert.equal(notes4[0]!.body, "ab", "The latest input must reach the ledger.");
			assert.deepEqual(h4.runtimeErrors, [], "The host reported plugin UI errors.");
		} finally {
			await h4.dispose();
		}

		// 12) 标题与快捷键：首尾空格归一后落库且不重复保存；选中即聚焦；Ctrl+S 全局拦截。
		const h5 = await setup({ autosaveDelayMs: 40 });
		try {
			const c5 = h5.container;
			const newBtn5 = findButton(c5, "New note");
			assert.ok(newBtn5, "The New note button is missing.");
			await act(async () => { newBtn5!.click(); await flush(); });
			const area5 = c5.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")!;
			area5.value = "body for title";
			area5.dispatchEvent(new h5.dom.window.Event("input", { bubbles: true }));
			const titleInput5 = c5.querySelector<HTMLInputElement>(".nt-title");
			assert.ok(titleInput5, "The editor title input is missing.");
			assert.equal(titleInput5!.getAttribute("maxlength"), "200", "The title input must cap the title length.");
			titleInput5!.value = "Fractions ";
			titleInput5!.dispatchEvent(new h5.dom.window.Event("input", { bubbles: true }));
			await act(async () => { findButton(c5, "Save")!.click(); await flush(); });
			assert.equal(c5.querySelector(".nt-save-state")?.textContent, "Saved", "The save must end in the saved state.");
			const notes5 = await h5.readNotes();
			assert.equal(notes5[0]!.title, "Fractions", "The title must be trimmed before it reaches the ledger.");
			const calls5 = h5.updateCalls();
			// 继续停顿：归一后的标题不再算作改动，不得产生冗余保存。
			await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
			assert.equal(h5.updateCalls(), calls5, "A trimmed title must not trigger a redundant save.");
			assert.equal(c5.querySelector(".nt-save-state")?.textContent, "Saved", "A trimmed title must keep the saved state.");
			assert.equal((await h5.readNotes()).length, 1, "A redundant save must not add ledger rows.");

			// 选中列表行：焦点必须落在编辑区。
			await act(async () => { newBtn5!.click(); await flush(); });
			const second5 = c5.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")!;
			second5.value = "second note body";
			second5.dispatchEvent(new h5.dom.window.Event("input", { bubbles: true }));
			await act(async () => { findButton(c5, "Save")!.click(); await flush(); });
			const row5 = [...c5.querySelectorAll<HTMLElement>(".nt-item-title")].find(node => node.textContent?.trim() === "Fractions");
			assert.ok(row5, "The note row is missing.");
			await act(async () => { row5!.click(); await flush(); });
			assertSameNode(h5.dom.document.activeElement, c5.querySelector(".nt-editor-textarea"), "Selecting a note must move the focus into the editor.");
		} finally {
			await h5.dispose();
		}

		// 13) 首行标题：以 # 开头的数字不被当成 Markdown 标题标记。
		const h6 = await setup({ autosaveDelayMs: 60000 });
		try {
			const c6 = h6.container;
			const newBtn6 = findButton(c6, "New note");
			assert.ok(newBtn6, "The New note button is missing.");
			await act(async () => { newBtn6!.click(); await flush(); });
			const area6 = c6.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")!;
			area6.value = "#123 keep hash";
			area6.dispatchEvent(new h6.dom.window.Event("input", { bubbles: true }));
			await act(async () => { findButton(c6, "Save")!.click(); await flush(); });
			const notes6 = await h6.readNotes();
			assert.equal(notes6[0]!.title, "#123 keep hash", "A leading hash without a space is not a Markdown title marker.");
			assert.deepEqual(h6.runtimeErrors, [], "The host reported plugin UI errors.");
		} finally {
			await h6.dispose();
		}

		// 14) Ctrl+S 必须真正触发保存：按键前账本仍是旧值，按键后才变成新值。
		// 自动保存时长拉到 60000ms，确保「按键前的旧值」不会被防抖兜底提前落库。
		const h7 = await setup({ autosaveDelayMs: 60000 });
		try {
			const c7 = h7.container;
			const newBtn7 = findButton(c7, "New note");
			assert.ok(newBtn7, "The New note button is missing.");
			await act(async () => { newBtn7!.click(); await flush(); });
			const area7 = c7.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
			assert.ok(area7, "The immediate new note must open the editor.");
			area7!.value = "shortcut body";
			area7!.dispatchEvent(new h7.dom.window.Event("input", { bubbles: true }));
			await act(async () => { findButton(c7, "Save")!.click(); await flush(); });
			let notes7 = await h7.readNotes();
			assert.equal(notes7.length, 1, "The note must be persisted before the shortcut checks.");
			assert.equal(notes7[0]!.title, "shortcut body", "The default title must be completed from the body.");
			assert.equal(notes7[0]!.body, "shortcut body", "The body must be persisted before the shortcut checks.");

			// 14a) 标题框里按 Ctrl+S：按键前账本仍是旧标题，按键后才是新标题。
			const title7 = c7.querySelector<HTMLInputElement>(".nt-title");
			assert.ok(title7, "The editor title input is missing.");
			title7!.value = "Shortcut title";
			title7!.dispatchEvent(new h7.dom.window.Event("input", { bubbles: true }));
			await act(async () => { await flush(); });
			notes7 = await h7.readNotes();
			assert.equal(notes7[0]!.title, "shortcut body", "The typed title must not reach the ledger before the shortcut.");
			assert.equal(c7.querySelector(".nt-save-state")?.textContent, "Unsaved", "The typed title must mark the note as unsaved.");
			const titleShortcut = keyEvent(h7.dom.window, { key: "s", ctrlKey: true });
			title7!.dispatchEvent(titleShortcut);
			assert.equal(titleShortcut.defaultPrevented, true, "Ctrl+S in the title input must be intercepted.");
			await act(async () => { await waitFor(() => c7.querySelector(".nt-save-state")?.textContent === "Saved"); });
			assert.equal(c7.querySelector(".nt-save-state")?.textContent, "Saved", "The shortcut save must end in the saved state.");
			notes7 = await h7.readNotes();
			assert.equal(notes7[0]!.title, "Shortcut title", "Ctrl+S in the title input must persist the typed title.");
			assert.equal(notes7[0]!.body, "shortcut body", "Ctrl+S in the title input must keep the body in the ledger.");

			// 14b) 预览态里按 Ctrl+S：切换本身先 flush，按键前账本仍是旧标题，按键后才是新标题。
			await act(async () => { findButton(c7, "Preview")!.click(); await flush(); });
			const previewNode = c7.querySelector<HTMLElement>(".nt-editor .nt-pane [data-plugin-ui-widget]");
			assert.ok(previewNode, "The preview widget is missing.");
			const title8 = c7.querySelector<HTMLInputElement>(".nt-title");
			assert.ok(title8, "The editor title input is missing.");
			title8!.value = "Preview title";
			title8!.dispatchEvent(new h7.dom.window.Event("input", { bubbles: true }));
			await act(async () => { await flush(); });
			notes7 = await h7.readNotes();
			assert.equal(notes7[0]!.title, "Shortcut title", "The typed title must not reach the ledger before the preview shortcut.");
			const previewShortcut = keyEvent(h7.dom.window, { key: "s", ctrlKey: true });
			previewNode!.dispatchEvent(previewShortcut);
			assert.equal(previewShortcut.defaultPrevented, true, "Ctrl+S in the preview mode must be intercepted.");
			await act(async () => { await waitFor(() => c7.querySelector(".nt-save-state")?.textContent === "Saved"); });
			notes7 = await h7.readNotes();
			assert.equal(notes7[0]!.title, "Preview title", "Ctrl+S in the preview mode must persist the typed title.");
			assert.deepEqual(h7.runtimeErrors, [], "The host reported plugin UI errors.");
		} finally {
			await h7.dispose();
		}

		// 15) 保存口径如实显示 + 无改动不冗余落库：
		// 改了又改回原样必须立刻回到「Saved」，没有改动时手动保存不得写账本。
		// 自动保存时长拉到 60000ms，确保观察到的状态变化不靠防抖兜底。
		const h8 = await setup({ autosaveDelayMs: 60000 });
		try {
			const c8 = h8.container;
			const saveState8 = () => c8.querySelector(".nt-save-state")?.textContent ?? "";
			const alertText8 = () => c8.querySelector(".nt-editor-error[role='alert']")?.textContent?.trim() ?? "";
			const newBtn8 = findButton(c8, "New note");
			assert.ok(newBtn8, "The New note button is missing.");
			await act(async () => { newBtn8!.click(); await flush(); });
			const area8 = c8.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
			assert.ok(area8, "The immediate new note must open the editor.");
			area8!.value = "revert body";
			area8!.dispatchEvent(new h8.dom.window.Event("input", { bubbles: true }));
			await act(async () => { findButton(c8, "Save")!.click(); await flush(); });
			const calls8 = h8.updateCalls();
			const notes8 = await h8.readNotes();
			assert.equal(notes8.length, 1, "The note must be persisted before the save-state checks.");
			assert.equal(notes8[0]!.title, "revert body", "The default title must be completed from the body.");

			// 15a) 正文改了又改回原样：标签必须如实回到「Saved」，且不得产生冗余写入。
			area8!.value = "revert body changed";
			area8!.dispatchEvent(new h8.dom.window.Event("input", { bubbles: true }));
			assert.equal(saveState8(), "Unsaved", "A changed body must mark the note as unsaved.");
			area8!.value = "revert body";
			area8!.dispatchEvent(new h8.dom.window.Event("input", { bubbles: true }));
			assert.equal(saveState8(), "Saved", "Reverting the body must bring the save state back to saved.");
			assert.equal(alertText8(), "", "Reverting the body must not leave an error message.");
			assert.equal(h8.updateCalls(), calls8, "Reverting the body must not write to the ledger.");

			// 15b) 标题框改了又改回原样：同样如实回到「Saved」。
			const title8 = c8.querySelector<HTMLInputElement>(".nt-title");
			assert.ok(title8, "The editor title input is missing.");
			const originalTitle8 = title8!.value;
			title8!.value = "Changed title";
			title8!.dispatchEvent(new h8.dom.window.Event("input", { bubbles: true }));
			assert.equal(saveState8(), "Unsaved", "A changed title must mark the note as unsaved.");
			title8!.value = originalTitle8;
			title8!.dispatchEvent(new h8.dom.window.Event("input", { bubbles: true }));
			assert.equal(saveState8(), "Saved", "Reverting the title must bring the save state back to saved.");
			assert.equal(alertText8(), "", "Reverting the title must not leave an error message.");
			assert.equal(h8.updateCalls(), calls8, "Reverting the title must not write to the ledger.");

			// 15c) 无改动时按 Ctrl+S：必须被拦截，但不得写冗余账本行、不得前移 updated_at。
			// 先另建并保存一条笔记，再点回第一条：此时保存状态标签为空（这条笔记还没做过保存动作）。
			await act(async () => { newBtn8!.click(); await flush(); });
			const secondArea8 = c8.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")!;
			secondArea8.value = "second body";
			secondArea8.dispatchEvent(new h8.dom.window.Event("input", { bubbles: true }));
			await act(async () => { findButton(c8, "Save")!.click(); await flush(); });
			const firstRow8 = [...c8.querySelectorAll<HTMLElement>(".nt-item-title")].find(node => node.textContent?.trim() === "revert body");
			assert.ok(firstRow8, "The note row is missing.");
			await act(async () => { firstRow8!.click(); await flush(); });
			assert.equal(saveState8(), "", "A freshly selected note must start without a save state label.");
			const beforeShortcut8 = h8.updateCalls();
			const beforeNote8 = (await h8.readNotes()).find(note => note.title === "revert body")!;
			const shortcut8 = keyEvent(h8.dom.window, { key: "s", ctrlKey: true });
			c8.querySelector<HTMLTextAreaElement>(".nt-editor-textarea")!.dispatchEvent(shortcut8);
			assert.equal(shortcut8.defaultPrevented, true, "Ctrl+S must be intercepted by the plugin.");
			await act(async () => { await flush(); });
			assert.equal(h8.updateCalls(), beforeShortcut8, "Ctrl+S without changes must not write to the ledger.");
			const afterNote8 = (await h8.readNotes()).find(note => note.title === "revert body")!;
			assert.equal(afterNote8.updated_at, beforeNote8.updated_at, "Ctrl+S without changes must not move the updated time.");
			assert.equal(saveState8(), "Saved", "Ctrl+S without changes must end in the saved state.");

			// 15d) 无改动时点「Save」：同样不写账本、不前移 updated_at。
			const beforeButton8 = h8.updateCalls();
			await act(async () => { findButton(c8, "Save")!.click(); await flush(); });
			assert.equal(h8.updateCalls(), beforeButton8, "The Save button without changes must not write to the ledger.");
			const afterButton8 = (await h8.readNotes()).find(note => note.title === "revert body")!;
			assert.equal(afterButton8.updated_at, beforeNote8.updated_at, "The Save button without changes must not move the updated time.");
			assert.equal(saveState8(), "Saved", "The Save button without changes must end in the saved state.");
			assert.deepEqual(h8.runtimeErrors, [], "The host reported plugin UI errors.");
		} finally {
			await h8.dispose();
		}

		// 16) 列表顺序、默认编辑态与点击已选中行聚焦（全新激活的实例）。
		const h9 = await setup({ autosaveDelayMs: 40 });
		try {
			const c9 = h9.container;
			const titles9 = () => [...c9.querySelectorAll<HTMLElement>(".nt-item-title")].map(node => node.textContent?.trim() ?? "");
			// 预置两条笔记：先建的更旧，后建的更新更晚。
			await act(async () => {
				await h9.handlers.get("notes.create")!({ title: "Older", body: "Older body.", source: { kind: "manual" } });
				await flush();
			});
			await act(async () => {
				await new Promise(resolve => setTimeout(resolve, 5));
				await h9.handlers.get("notes.create")!({ title: "Newer", body: "Newer body.", source: { kind: "manual" } });
				await flush();
			});
			await act(async () => { await waitFor(() => titles9().length === 2); });
			assert.deepEqual(titles9(), ["Newer", "Older"], "The list must show the most recently updated note first.");

			// 全新实例点击已有笔记：直接进入编辑态并聚焦编辑区，无需先点「Edit」。
			const olderRow9 = [...c9.querySelectorAll<HTMLElement>(".nt-item-title")].find(node => node.textContent?.trim() === "Older");
			assert.ok(olderRow9, "The older note row is missing.");
			await act(async () => { olderRow9!.click(); await flush(); });
			const area9 = c9.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
			assert.ok(area9, "A fresh instance must open the selected note in edit mode.");
			assertSameNode(h9.dom.document.activeElement, area9, "A fresh instance must focus the editor when a note is selected.");

			// 点击已选中的行：焦点回到编辑区（不走离开流程，也不重建编辑区）。
			const search9 = c9.querySelector<HTMLInputElement>(".nt-search");
			assert.ok(search9, "The search box is missing.");
			await act(async () => { search9!.focus(); });
			assertSameNode(h9.dom.document.activeElement, search9, "The search box must take the focus.");
			const olderRow9b = [...c9.querySelectorAll<HTMLElement>(".nt-item-title")].find(node => node.textContent?.trim() === "Older");
			assert.ok(olderRow9b, "The older note row is missing.");
			await act(async () => { olderRow9b!.click(); await flush(); });
			assertSameNode(h9.dom.document.activeElement, area9, "Clicking the selected note row must return the focus to the editor.");
			assertSameNode(c9.querySelector<HTMLTextAreaElement>(".nt-editor-textarea"), area9, "Clicking the selected note row must not rebuild the editor.");

			// 编辑较早的笔记并保存：它浮到列表首位，归属栏的更新时间同步刷新。
			const notes9Before = await h9.readNotes();
			const olderBefore9 = notes9Before.find(note => note.title === "Older")!;
			const updatedBefore9 = c9.querySelector<HTMLElement>(".nt-updated")?.getAttribute("title") ?? "";
			assert.equal(updatedBefore9, new Date(olderBefore9.updated_at).toLocaleString(), "The provenance bar must show the full update time in the title attribute.");
			const shortText9 = c9.querySelector<HTMLElement>(".nt-updated")?.textContent ?? "";
			assert.doesNotMatch(shortText9, /:\d{2}:\d{2}/, `The update time must use the short format without seconds: ${shortText9}`);
			await act(async () => {
				area9!.value = "Older body, edited.";
				area9!.dispatchEvent(new h9.dom.window.Event("input", { bubbles: true }));
				await flush();
			});
			await act(async () => { findButton(c9, "Save")!.click(); await flush(); });
			const notes9After = await h9.readNotes();
			const olderAfter9 = notes9After.find(note => note.title === "Older")!;
			assert.notEqual(olderAfter9.updated_at, olderBefore9.updated_at, "Saving must move the update time forward.");
			assert.equal(c9.querySelector<HTMLElement>(".nt-updated")?.getAttribute("title"), new Date(olderAfter9.updated_at).toLocaleString(), "The provenance bar must refresh the update time after the save.");
			assert.equal(titles9()[0], "Older", "The edited note must move to the top of the list.");

			// 新建的笔记位于列表首位。
			await act(async () => { findButton(c9, "New note")!.click(); await flush(); });
			await act(async () => { await waitFor(() => titles9().length === 3); });
			assert.equal(titles9()[0], "Untitled", "A new note must appear at the top of the list.");
			assert.deepEqual(h9.runtimeErrors, [], "The host reported plugin UI errors.");
		} finally {
			await h9.dispose();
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
		area!.value = "Rule of the day\nThe rule for today.";
		area!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		await act(async () => { await waitFor(() => Boolean(container.querySelector(".nt-save-state")?.textContent === "Saved")); });
		// 列表摘要取正文首个非空行；与标题相同时改取下一行，摘要不与标题重复。
		assert.equal(container.querySelector(".nt-item-summary")?.textContent?.trim(), "The rule for today.", "The list summary must not repeat the title.");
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

		// 5) 父文件夹行有展开箭头，计数含子孙文件夹的笔记；新建子文件夹后父级自动展开。
		const parentRow = container.querySelector<HTMLElement>(`[data-plugin-tree-row='folder:${folders[0]!.id}']`);
		assert.ok(parentRow, "The parent folder row is missing.");
		const disclosure = parentRow!.querySelector("[data-plugin-tree-control='disclosure']");
		assert.ok(disclosure, "A parent folder must render a disclosure arrow.");
		assert.equal(disclosure!.getAttribute("aria-expanded"), "true", "Creating a subfolder must auto-expand its parent folder.");
		assert.ok(container.querySelector<HTMLElement>(`[data-plugin-tree-row='folder:${subfolder!.id}']`), "The auto-expanded parent must show the subfolder row.");
		const notesInSub = await h.readNotes();
		assert.equal(notesInSub.length, 1);

		// 5b) 选中空文件夹：显示「文件夹为空」空态，且不提供「清空筛选」按钮。
		const subRow = container.querySelector<HTMLElement>(`[data-plugin-tree-row='folder:${subfolder!.id}']`);
		assert.ok(subRow, "The subfolder row is missing.");
		const subButton = [...subRow!.querySelectorAll<HTMLElement>("button")].find(node => node.textContent?.trim() === "Circles");
		assert.ok(subButton, "The subfolder name button is missing.");
		await act(async () => { subButton!.click(); await flush(); });
		assert.deepEqual(titles(), [], "An empty folder must not list any note.");
		const emptyState = container.querySelector(".nt-list .nt-empty")?.textContent ?? "";
		assert.ok(emptyState.length > 0, "The empty-folder empty state is missing.");
		assert.match(emptyState, /folder is empty/i, `The empty-folder state must say the folder is empty: ${emptyState}`);
		assert.equal(findButton(container, "Clear filters"), undefined, "The empty-folder state must not offer a clear-filters button.");

		// 6) 选中父文件夹：列表含该文件夹及其子孙文件夹的笔记。
		const folderButton = [...parentRow!.querySelectorAll<HTMLElement>("button")].find(node => node.textContent?.trim() === "Algebra");
		assert.ok(folderButton, "The folder name button is missing.");
		await act(async () => { folderButton!.click(); });
		await act(async () => { await flush(); });
		assert.deepEqual(titles(), ["Rule of the day"], "Selecting a folder must list its notes.");

		// 7) 本地搜索：标题与正文都参与不区分大小写的匹配。
		const search = container.querySelector<HTMLInputElement>(".nt-search");
		assert.ok(search, "The search box is missing.");
		await act(async () => {
			search!.value = "RULE OF";
			search!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
			await flush();
		});
		assert.deepEqual(titles(), ["Rule of the day"], "The search must match the title.");
		await act(async () => {
			search!.value = "nothing here";
			search!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
			await flush();
		});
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

		// 9) 先选中子文件夹，再级联删除父文件夹：选中的文件夹随之消失。
		const subRow2 = container.querySelector<HTMLElement>(`[data-plugin-tree-row='folder:${subfolder!.id}']`);
		assert.ok(subRow2, "The subfolder row is missing.");
		const subButton2 = [...subRow2!.querySelectorAll<HTMLElement>("button")].find(node => node.textContent?.trim() === "Circles");
		assert.ok(subButton2, "The subfolder name button is missing.");
		await act(async () => { subButton2!.click(); await flush(); });
		assert.deepEqual(titles(), [], "The subfolder holds no note.");

		// 10) 删除文件夹：笔记完整保留并归入未归类。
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
		// 级联删除后：选中的子文件夹已不存在，视图回落 All notes，列表正常展示。
		assert.deepEqual(titles(), ["Rule of the day"], "The list must fall back to All notes after the selected folder is deleted.");

		// 11) 重命名当前选中笔记：标题框同步为新标题，继续编辑保存也不改回旧标题。
		const rowTitle = [...container.querySelectorAll<HTMLElement>(".nt-item-title")].find(node => node.textContent?.trim() === "Rule of the day");
		assert.ok(rowTitle, "The note row is missing.");
		await act(async () => { rowTitle!.click(); await flush(); });
		const noteTrigger = container.querySelector<HTMLElement>("button[aria-label='Note actions for Rule of the day']");
		assert.ok(noteTrigger, "The note menu trigger is missing.");
		await act(async () => { noteTrigger!.click(); await flush(); });
		const renameItem = [...dom.document.querySelectorAll<HTMLElement>("[role='menuitem']")].find(node => node.textContent?.trim() === "Rename");
		assert.ok(renameItem, "The note menu is missing the rename item.");
		await act(async () => { renameItem!.click(); await flush(); });
		dialog = dialogScroll();
		assert.ok(dialog, "The rename dialog did not open.");
		dialog!.querySelector<HTMLInputElement>("input")!.value = "Renamed rule";
		await act(async () => { findButton(dialog!, "Save")!.click(); await flush(); });
		assert.equal(container.querySelector<HTMLInputElement>(".nt-title")?.value, "Renamed rule", "Renaming the current note must sync the title input.");
		const editorArea = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(editorArea, "The editor textarea is missing.");
		editorArea!.value = "Rule of the day\nThe rule for today, edited.";
		editorArea!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		await act(async () => { findButton(container, "Save")!.click(); await flush(); });
		notes = await h.readNotes();
		assert.equal(notes[0]!.title, "Renamed rule", "Saving after a rename must not revert the title.");
		assert.equal(notes[0]!.body, "Rule of the day\nThe rule for today, edited.", "The edited body must be persisted.");

		// 12) 摘要去重：正文以 Markdown 标题起头、标题由默认补全去掉标记时，摘要取下一个非空行。
		await act(async () => { findButton(container, "New note")!.click(); await flush(); });
		const headingArea = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(headingArea, "The immediate new note must open the editor.");
		headingArea!.value = "# Heading title\nSecond line body";
		headingArea!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		await act(async () => { findButton(container, "Save")!.click(); await flush(); });
		await act(async () => { await waitFor(() => Boolean(container.querySelector(".nt-item-title"))); });
		notes = await h.readNotes();
		const headingNote = notes.find(note => note.body === "# Heading title\nSecond line body");
		assert.ok(headingNote, "The heading note must be persisted.");
		assert.equal(headingNote!.title, "Heading title", "The default title must drop the Markdown heading marker.");
		const headingItem = [...container.querySelectorAll<HTMLElement>(".nt-item")]
			.find(node => node.querySelector(".nt-item-title")?.textContent?.trim() === "Heading title");
		assert.ok(headingItem, "The heading note row is missing.");
		assert.equal(headingItem!.querySelector(".nt-item-summary")?.textContent?.trim(), "Second line body",
			"The list summary must not repeat the title of a note whose body starts with a Markdown heading.");

		// 13) 归属栏随数据同步：移动、重命名与「数据未变不重建」。
		const h2 = await setup({ autosaveDelayMs: 40 });
		try {
			const c2 = h2.container;
			const newNote2 = findButton(c2, "New note");
			assert.ok(newNote2, "The New note button is missing.");
			await act(async () => { newNote2!.click(); await flush(); });
			const area2 = c2.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
			assert.ok(area2, "The immediate new note must open the editor.");
			area2!.value = "Movable note";
			area2!.dispatchEvent(new h2.dom.window.Event("input", { bubbles: true }));
			await act(async () => { await waitFor(() => c2.querySelector(".nt-save-state")?.textContent === "Saved"); });

			// 建一个文件夹，供移动与重命名用。
			await act(async () => { findButton(c2, "New folder")!.click(); await flush(); });
			const folderDialog2 = h2.dom.document.querySelector<HTMLElement>("[data-plugin-ui-dialog-scroll]");
			assert.ok(folderDialog2, "The new-folder dialog did not open.");
			folderDialog2!.querySelector<HTMLInputElement>("input")!.value = "Algebra";
			await act(async () => { findButton(folderDialog2!, "Create")!.click(); await flush(); });
			const folders2 = await h2.readFolders();
			assert.equal(folders2.length, 1, "The folder must be created.");

			// 移动之前的归属栏下拉：作为「重建新节点」的对照。
			const selectBefore2 = c2.querySelector<HTMLSelectElement>(".nt-editor .nt-folder-select");
			assert.ok(selectBefore2, "The provenance folder select is missing.");

			// 经列表行菜单把当前笔记移入该文件夹。
			const noteTrigger2 = c2.querySelector<HTMLElement>("button[aria-label='Note actions for Movable note']");
			assert.ok(noteTrigger2, "The note row menu trigger is missing.");
			await act(async () => { noteTrigger2!.click(); await flush(); });
			const moveItem2 = [...h2.dom.document.querySelectorAll<HTMLElement>("[role='menuitem']")].find(node => node.textContent?.trim() === "Move to folder");
			assert.ok(moveItem2, "The note menu is missing the move item.");
			await act(async () => { moveItem2!.click(); await flush(); });
			const moveDialog2 = h2.dom.document.querySelector<HTMLElement>("[data-plugin-ui-dialog-scroll]");
			assert.ok(moveDialog2, "The move dialog did not open.");
			const moveSelect2 = moveDialog2!.querySelector<HTMLSelectElement>("select");
			assert.ok(moveSelect2, "The move dialog is missing the folder select.");
			selectOption(moveSelect2!, folders2[0]!.id);
			await act(async () => { findButton(moveDialog2!, "Move note")!.click(); await flush(); });
			const selectAfter2 = c2.querySelector<HTMLSelectElement>(".nt-editor .nt-folder-select");
			assert.ok(selectAfter2, "The provenance folder select is missing after the move.");
			assert.equal(selectAfter2!.value, folders2[0]!.id, "The provenance folder select must show the new folder.");
			assertDifferentNode(selectAfter2, selectBefore2, "Moving the current note must rebuild the provenance controls.");
			// 移动只改归属、不改内容：归属栏的更新时间必须与账本一致，不得被移动无谓前移。
			const movedNote2 = (await h2.readNotes()).find(note => note.title === "Movable note");
			assert.ok(movedNote2, "The moved note must still exist.");
			assert.equal(c2.querySelector<HTMLElement>(".nt-updated")?.getAttribute("title"), new Date(movedNote2!.updated_at).toLocaleString(),
				"The provenance bar must show the update time in sync with the ledger after the move.");

			// 经文件夹行菜单重命名当前笔记所属文件夹：下拉选项文本同步。
			const folderTrigger2 = c2.querySelector<HTMLElement>("button[aria-label='Folder actions for Algebra']");
			assert.ok(folderTrigger2, "The folder menu trigger is missing.");
			await act(async () => { folderTrigger2!.click(); await flush(); });
			const renameItem2 = [...h2.dom.document.querySelectorAll<HTMLElement>("[role='menuitem']")].find(node => node.textContent?.trim() === "Rename folder");
			assert.ok(renameItem2, "The folder menu is missing the rename item.");
			await act(async () => { renameItem2!.click(); await flush(); });
			const renameDialog2 = h2.dom.document.querySelector<HTMLElement>("[data-plugin-ui-dialog-scroll]");
			assert.ok(renameDialog2, "The rename dialog did not open.");
			renameDialog2!.querySelector<HTMLInputElement>("input")!.value = "Algebra II";
			await act(async () => { findButton(renameDialog2!, "Save")!.click(); await flush(); });
			const optionText2 = c2.querySelector<HTMLElement>(".nt-editor .nt-folder-select")?.querySelector(`option[value="${folders2[0]!.id}"]`)?.textContent;
			assert.equal(optionText2, "Algebra II", "The provenance select must show the renamed folder.");

			// 归属数据未变化的刷新：不得重建归属栏控件（不打断展开中的下拉）。
			const selectStable2 = c2.querySelector<HTMLSelectElement>(".nt-editor .nt-folder-select");
			assert.ok(selectStable2, "The provenance folder select is missing.");
			await act(async () => {
				await h2.handlers.get("notes.create")!({ title: "Another", body: "Another body.", source: { kind: "manual" } });
				await flush();
			});
			await act(async () => { await waitFor(() => c2.querySelectorAll(".nt-item").length === 2); });
			assertSameNode(c2.querySelector<HTMLSelectElement>(".nt-editor .nt-folder-select"), selectStable2, "A refresh that does not change the ownership data must not rebuild the provenance controls.");
			assert.deepEqual(h2.runtimeErrors, [], "The host reported plugin UI errors.");
		} finally {
			await h2.dispose();
		}

		// 14) 样式表静态检查：三档容器查询、列表栏两行布局与省略号规则。
		const styles = fs.readFileSync(pluginSource("styles.css"), "utf8");
		assert.match(styles, /container-type:\s*inline-size/, "The library root must declare an inline-size container context.");
		assert.match(styles, /container-name:\s*nt-root/, "The library root must name its container.");
		assert.match(styles, /@container\s+nt-root[^{]*min-width:\s*1100px/, "The wide container tier must be declared.");
		assert.match(styles, /@container\s+nt-root[^{]*min-width:\s*760px/, "The medium container tier must be declared.");
		assert.match(styles, /@container\s+nt-root[^{]*max-width:\s*759px/, "The narrow container tier must be declared.");
		assert.match(styles, /minmax\(180px,\s*240px\)\s*minmax\(220px,\s*320px\)\s*minmax\(280px,\s*1fr\)/, "The wide tier must cap the three columns.");
		assert.match(styles, /minmax\(170px,\s*0\.85fr\)\s*minmax\(200px,\s*1\.15fr\)\s*minmax\(320px,\s*2fr\)/, "The medium tier must use proportional tracks.");
		assert.match(styles, /clamp\(210px,\s*38cqi,\s*260px\)/, "The narrow tier must fold the tree and the list into one column.");
		assert.match(styles, /grid-row:\s*1\s*\/\s*-1/, "The narrow tier must let the editor span both rows.");
		assert.match(styles, /\.nt-search[^{]*\{[^}]*grid-column:\s*1\s*\/\s*-1/s, "The search box must occupy the first row of the list bar alone.");
		assert.match(styles, /\.nt-item-time[^{]*\{[^}]*text-overflow:\s*ellipsis/s, "The list time column must truncate with an ellipsis.");
		assert.match(styles, /\.nt-tree-label[^{]*\{[^}]*text-overflow:\s*ellipsis/s, "The tree row name must truncate with an ellipsis.");
		assert.match(styles, /\.nt-tree-row[^{]*\{[^}]*display:\s*flex/s, "The tree row must lay the name and the row menu out horizontally.");
		// 三档范围必须互斥：中档带上界，宽档才不会被中档覆盖成死代码。
		assert.match(styles, /@container\s+nt-root\s*\(\s*min-width:\s*760px\s*\)\s*and\s*\(\s*max-width:\s*1099px\s*\)/, "The medium tier must be bounded so it cannot override the wide tier.");
		assert.match(styles, /grid-template-rows:\s*minmax\(110px,\s*35%\)\s*minmax\(0,\s*1fr\)/, "The narrow tier must keep a minimum tree row height.");
		// 宿主控件挂在自己的 [data-plugin-ui-widget] 容器里：样式必须命中它，
		// 不能再用宿主根本不提供的 .nt-button 类。
		assert.match(styles, /\.nt-item-meta\s*>\s*\[data-plugin-ui-widget\]/, "The list row menu must be styled through the host widget container.");
		assert.match(styles, /\.nt-tree-row\s*>\s*\[data-plugin-ui-widget\]/, "The tree row menu must be styled through the host widget container.");
		assert.doesNotMatch(styles, /\.nt-item-meta\s+\.nt-button|\.nt-tree-row\s+\.nt-button/, "The stylesheet must not keep the dead .nt-button selectors.");

		assert.deepEqual(h.runtimeErrors, [], "The host reported plugin UI errors.");
	} finally {
		await h.dispose();
	}
});

reported(it, "ST-S01-09", "真实宿主界面：捕获、AI 整理与导出", async () => {
	// sess-1 是「仍然存在」的来源会话：Open session 必须能回跳；
	// 其他会话 id 视为已删除，回跳必须被阻止。
	const h = await setup({ autosaveDelayMs: 40, sessions: ["sess-1"] });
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
		// 笔记库默认处于编辑态：不再需要先点「Edit」。
		assert.ok(findButton(container, "Preview"), "The library must open in edit mode, so the mode toggle reads Preview.");
		assert.ok(container.querySelector(".nt-editor-textarea"), "The editor must open in edit mode by default.");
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
		// 关闭导出对话框：后续捕获必须拿到新对话框。
		const closeExport = findButton(dialog!, "Close");
		assert.ok(closeExport, "The export dialog is missing the close button.");
		await act(async () => { closeExport!.click(); await flush(); });

		// 7) 超长引文：溯源栏截断展示，全文放在 title 属性里。
		const longSelection = "L".repeat(200);
		(dom.window as unknown as { getSelection: () => { toString: () => string } }).getSelection = () => ({
			toString: () => longSelection,
		});
		await act(async () => {
			capture!.run({ surface: "session", placement: "top-bar", view: { sessionId: "sess-2", kind: "teaching", title: "Long lesson", transcript: [{ id: "m-2", role: "assistant", parts: [{ type: "text", text: "assistant body" }] }] } } as never);
			await flush();
		});
		dialog = dialogScroll();
		assert.ok(dialog, "The capture dialog did not open for the long selection.");
		await act(async () => { findButton(dialog!, "Save note")!.click(); await flush(); });
		const quote = container.querySelector<HTMLElement>(".nt-captured");
		assert.ok(quote, "The captured quote is missing from the provenance bar.");
		assert.ok((quote!.textContent?.length ?? 0) <= 161, "The captured quote must be truncated for display.");
		assert.equal(quote!.getAttribute("title"), longSelection, "The captured quote must keep the full text in the title attribute.");

		// 8) 捕获对话框：展示来源会话与捕获时间，但不展示内部消息 id；提供两个保存入口。
		(dom.window as unknown as { getSelection: () => { toString: () => string } }).getSelection = () => ({ toString: () => "" });
		await act(async () => {
			capture!.run({ surface: "session", placement: "top-bar", view: { sessionId: "sess-3", kind: "teaching", title: "Id check", transcript: [{ id: "m-42", role: "assistant", parts: [{ type: "text", text: "assistant body" }] }] } } as never);
			await flush();
		});
		dialog = dialogScroll();
		assert.ok(dialog, "The capture dialog did not open.");
		assert.ok(!dialog!.textContent?.includes("m-42"), "The capture dialog must not show the internal message id.");
		assert.ok(dialog!.textContent?.includes("Id check"), "The capture dialog must show the source session title.");
		const captureButtons9 = [...dialog!.querySelectorAll("button")].map(node => node.textContent?.trim());
		assert.ok(captureButtons9.includes("Save note"), "The capture dialog must offer the Save note button.");
		assert.ok(captureButtons9.includes("Save & open in Notes"), "The capture dialog must offer the Save & open in Notes button.");
		await act(async () => { findButton(dialog!, "Cancel")!.click(); await flush(); });

		// 9) 「Save note」：落库、关闭对话框、留在当前会话（不跳转）。
		const notesBefore9 = (await h.readNotes()).length;
		const openViewBefore9 = h.navCalls.openView.length;
		await act(async () => {
			capture!.run({ surface: "session", placement: "top-bar", view: { sessionId: "sess-4", kind: "teaching", title: "Stay here", transcript: [{ id: "m-7", role: "assistant", parts: [{ type: "text", text: "assistant body" }] }] } } as never);
			await flush();
		});
		dialog = dialogScroll();
		assert.ok(dialog, "The capture dialog did not open.");
		await act(async () => { findButton(dialog!, "Save note")!.click(); await flush(); });
		assert.equal((await h.readNotes()).length, notesBefore9 + 1, "Save note must persist the captured note.");
		assert.equal(dialogScroll(), null, "Save note must close the dialog.");
		assert.equal(h.navCalls.openView.length, openViewBefore9, "Save note must stay in the current session.");

		// 10) 「Save & open in Notes」：落库、经宿主导航打开笔记库，新笔记选中、编辑态并聚焦。
		// 真实场景里焦点停在永不卸载的 document.body 上（弹窗的 opener 就是它）：
		// 宿主 HostDialog 关闭弹窗时会排入 setTimeout(restoreFocus) 把焦点抢回 body。
		h.dom.document.body.focus();
		await act(async () => {
			capture!.run({ surface: "session", placement: "top-bar", view: { sessionId: "sess-1", kind: "teaching", title: "Fractions lesson", transcript: [{ id: "m-8", role: "assistant", parts: [{ type: "text", text: "assistant body" }] }] } } as never);
			await flush();
		});
		dialog = dialogScroll();
		assert.ok(dialog, "The capture dialog did not open.");
		await act(async () => { findButton(dialog!, "Save & open in Notes")!.click(); await flush(); });
		assert.ok(h.navCalls.openView.includes("library"), "Save & open in Notes must navigate to the notes library.");
		const selected9 = container.querySelector(".nt-item-selected")?.textContent ?? "";
		assert.ok(selected9.includes("Fractions lesson"), "The captured note must be the selected one in the library.");
		const area9 = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(area9, "The captured note must open in edit mode.");
		// 跨过宿主的 restoreFocus 宏任务再断言：焦点必须仍然留在编辑区，不能被抢回 body。
		await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
		assertSameNode(h.dom.document.activeElement, area9, "The captured note must take the focus in the editor.");

		// 11) 落库失败：对话框保留、给出错误、不跳转。
		h.failCreate(new Error("Ledger is read-only."));
		await act(async () => {
			capture!.run({ surface: "session", placement: "top-bar", view: { sessionId: "sess-5", kind: "teaching", title: "Broken capture", transcript: [{ id: "m-9", role: "assistant", parts: [{ type: "text", text: "assistant body" }] }] } } as never);
			await flush();
		});
		dialog = dialogScroll();
		assert.ok(dialog, "The capture dialog did not open.");
		await act(async () => { findButton(dialog!, "Save & open in Notes")!.click(); await flush(); });
		assert.ok(dialogScroll(), "The capture dialog must stay open when the write fails.");
		assert.ok(dialogScroll()?.querySelector("[role='alert']")?.textContent?.trim(), "The capture dialog must show the write failure.");
		assert.equal(h.navCalls.openView.length, openViewBefore9 + 1, "A failed capture must not navigate.");
		h.failCreate(null);
		await act(async () => { findButton(dialogScroll()!, "Cancel")!.click(); await flush(); });

		// 12) 「Open session」：手工笔记没有该按钮；会话来源笔记先 flush 草稿再跳转；
		//     来源会话已删除或草稿落库失败时不跳转，并在编辑区给出提示。
		assert.ok(findButton(container, "Open session"), "A session-sourced note must offer the Open session button.");
		const areaOpen9 = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(areaOpen9, "The editor is missing.");
		areaOpen9!.value = "Draft before jumping back.";
		areaOpen9!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		await act(async () => { await flush(); });
		await act(async () => { findButton(container, "Open session")!.click(); await flush(); });
		assert.ok(h.navCalls.openSession.includes("sess-1"), "Open session must navigate to the source session.");
		const jumped9 = await h.readNotes();
		assert.ok(jumped9.some(note => note.body === "Draft before jumping back."), "Open session must flush the draft before navigating.");

		// 手工笔记没有「Open session」按钮。
		await act(async () => { findButton(container, "New note")!.click(); await flush(); });
		assert.equal(findButton(container, "Open session"), undefined, "A manual note must not offer the Open session button.");

		// 来源会话已删除：不跳转，编辑区给出提示。
		await act(async () => {
			capture!.run({ surface: "session", placement: "top-bar", view: { sessionId: "sess-gone", kind: "teaching", title: "Gone session", transcript: [{ id: "m-10", role: "assistant", parts: [{ type: "text", text: "assistant body" }] }] } } as never);
			await flush();
		});
		dialog = dialogScroll();
		assert.ok(dialog, "The capture dialog did not open.");
		await act(async () => { findButton(dialog!, "Save note")!.click(); await flush(); });
		const openSessionBefore9 = h.navCalls.openSession.length;
		await act(async () => { findButton(container, "Open session")!.click(); await flush(); });
		assert.equal(h.navCalls.openSession.length, openSessionBefore9, "A missing source session must not navigate.");
		assert.ok(container.querySelector(".nt-editor-error[role='alert']")?.textContent?.trim(), "The editor must report the missing source session.");

		// 草稿落库失败：不跳转，编辑区保留失败提示。
		const areaFail9 = container.querySelector<HTMLTextAreaElement>(".nt-editor-textarea");
		assert.ok(areaFail9, "The editor is missing.");
		areaFail9!.value = "Unsavable draft.";
		areaFail9!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		h.failUpdate(new Error("Ledger is read-only."));
		const openSessionBefore9b = h.navCalls.openSession.length;
		await act(async () => { findButton(container, "Open session")!.click(); await flush(); });
		assert.equal(h.navCalls.openSession.length, openSessionBefore9b, "A failed draft save must not navigate.");
		assert.ok(container.querySelector(".nt-editor-error[role='alert']")?.textContent?.includes("Ledger is read-only."), "The editor must report the failed save.");
		h.failUpdate(null);

		assert.deepEqual(h.runtimeErrors, [], "The host reported plugin UI errors.");
	} finally {
		await h.dispose();
	}
});
