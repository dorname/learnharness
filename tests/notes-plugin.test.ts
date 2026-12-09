import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { PluginAgentService } from "../src/core/plugin-agents.ts";
import type { ModelCatalogResponse } from "../src/core/contracts/models.ts";
import type { PluginLearningData, PluginNotification } from "../src/core/plugins.ts";
import type { PluginWorkerService } from "../src/core/plugin-workers.ts";
import { buildNotesDist } from "./notes-build.ts";

const require = createRequire(import.meta.url);
// OpenLogos 上报器：与插件包内用例共用同一份结果文件（logos/resources/verify/test-results.jsonl）。
const { reported } = require("../plugins/notes/tests/reporter.cjs") as {
	reported: (testFn: typeof test, id: string, name: string, fn: () => Promise<void>) => void;
};

// 仓库根目录：从测试文件位置推导，不依赖进程工作目录。
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 插件构建产物：模块加载时在系统临时目录新鲜构建一次，
// 不再读取工作区的 plugins/notes/dist（干净检出下工作区可能根本没有它）。
const notesDist = buildNotesDist();

// 宿主的数据位置在模块加载时求值：先指向系统临时目录，再动态导入宿主模块。
// 测试数据只写系统临时目录，绝不触碰仓库里的 plugins/notes/data/。
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-notes-host-"));
process.env.LH_DATA_DIR = path.join(root, "app-data");
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
// 全程禁止真实网络：任何出网请求都直接失败。
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Unexpected network in the notes host test"); };

const { createPluginHost } = await import("../src/server/plugin-host.ts");
const { createPluginInference } = await import("../src/server/plugin-inference.ts");

type CatalogModel = ModelCatalogResponse["models"][number];
type NoteRow = {
	id: string;
	title: string;
	body: string;
	folder_id: string | null;
	source: { kind: string; session_id?: string; message_id?: string; session_title?: string; captured_text?: string };
};
type FolderRow = { id: string; name: string; parent_id: string | null };
type Dispatch = { provider: string; id: string; background: boolean; context: TranscriptContext };

const cheapModel = { provider: "fixture", id: "cheap-model" };
const strongModel = { provider: "fixture", id: "strong-model" };
const modelEntry = (model: { provider: string; id: string }): CatalogModel => ({
	provider: model.provider, id: model.id, name: model.id, reasoning: false, input: ["text"],
	supportedLevels: ["off"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
});
const buildCatalog = (options: { cheap?: boolean; key?: boolean } = {}): ModelCatalogResponse => ({
	models: [modelEntry(cheapModel), modelEntry(strongModel)],
	providers: [{ id: "fixture", envVar: "FIXTURE_KEY", keyPresent: options.key ?? true }],
	defaults: { model: strongModel, thinkingLevel: "off" },
	rolePins: { researcher: null, demoBuilder: null, visualMaker: null, extractor: null, auditor: null, sideQuestion: null },
	slots: { strong: { model: strongModel }, cheap: options.cheap === false ? null : { model: cheapModel }, vision: null },
});

const refinedText = "# Tidy\n\nRefined body from the host fixture.";
const usage = { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

reported(test, "ST-S01-06", "真实宿主后端契约端到端", async () => {
	// 插件目录：把新鲜构建的 dist 复制到临时目录，宿主从那里加载真实构建产物。
	const directory = path.join(root, "plugins");
	fs.mkdirSync(path.join(directory, "notes"), { recursive: true });
	fs.cpSync(notesDist, path.join(directory, "notes", "dist"), { recursive: true });
	const manifest = JSON.parse(fs.readFileSync(path.join(directory, "notes", "dist", "manifest.json"), "utf8")) as { minAppVersion: string };

	let catalog = buildCatalog();
	const dispatches: Dispatch[] = [];
	const notifications: PluginNotification[] = [];
	let pluginDataDirectory = "";

	const host = createPluginHost({
		directory,
		appVersion: manifest.minAppVersion,
		onNotification: notification => { notifications.push(notification); },
		createServices(info) {
			pluginDataDirectory = info.dataDirectory;
			const adapter = createPluginInference({ signal: info.signal, dataDirectory: info.dataDirectory }, {
				catalog: () => structuredClone(catalog),
				providerKeyPresent: provider => provider === "fixture" && (catalog.providers[0]?.keyPresent ?? false),
				engineForSpec: (pin, background) => ({
					model: { api: "fixture", provider: pin.provider, id: pin.id } as never,
					level: pin.thinkingLevel ?? "off",
					streamFn: (_model, context) => {
						dispatches.push({ provider: pin.provider, id: pin.id, background, context: structuredClone(context) });
						const message: AssistantMessage = {
							role: "assistant", api: "fixture" as never, provider: pin.provider, model: pin.id,
							content: [{ type: "text", text: refinedText }], stopReason: "stop", timestamp: Date.now(),
							usage: structuredClone(usage),
						};
						const stream = new AssistantMessageEventStream();
						stream.push({ type: "start", partial: message });
						stream.push({ type: "done", reason: "stop", message });
						stream.end();
						return stream;
					},
				}),
			});
			return {
				learning: {} as PluginLearningData,
				inference: adapter.inference,
				agents: { dispose: async () => {} } as PluginAgentService,
				workers: { dispose: async () => {} } as PluginWorkerService,
				createBackgroundTool() { throw new Error("Unexpected background tool in the notes host test"); },
			};
		},
	});

	try {
		await host.setCommunityEnabled(true);
		await host.setEnabled("notes", true);
		const info = host.list().find(plugin => plugin.id === "notes");
		assert.equal(info?.status, "active", info?.error);
		assert.ok(pluginDataDirectory.startsWith(root), `The plugin data directory must stay inside the temporary root: ${pluginDataDirectory}`);
		assert.ok(!pluginDataDirectory.includes(path.join(repositoryRoot, "plugins", "notes")), "The plugin data directory must not be the repository data directory.");

		// 贡献装配：teacher 与 practice 各得到合法 save_note 工具与指令。
		for (const agent of ["teacher", "practice"]) {
			const contributions = host.agentContributions({ chatId: `chat-${agent}`, agent: agent as "teacher" }, []);
			assert.deepEqual(contributions.tools.map(tool => tool.name), ["save_note"], `${agent} must receive the save_note tool`);
			assert.equal(contributions.tools[0]?.label, "Save note", `${agent} must receive the labelled save_note tool`);
			assert.equal(typeof contributions.tools[0]?.description, "string", `${agent} must receive a described save_note tool`);
			const parameters = contributions.tools[0]?.parameters as { type?: string; required?: string[]; properties?: Record<string, unknown> } | undefined;
			assert.equal(parameters?.type, "object", `${agent} must receive an object schema`);
			assert.deepEqual(parameters?.required, ["title", "body"], `${agent} must receive the required save_note arguments`);
			assert.ok(parameters?.properties?.title && parameters?.properties?.body, `${agent} must receive the title and body properties`);
			assert.equal(contributions.instructions.length, 1, `${agent} must receive the save_note instructions`);
			assert.match(contributions.instructions[0] ?? "", /save_note/, `${agent} must receive instructions about save_note`);
		}

		// 经宿主包装后的工具执行 save_note：笔记落库，溯源会话来自注入的 chatId。
		const teacher = host.agentContributions({ chatId: "chat-teacher", agent: "teacher" }, []);
		const saved = await teacher.tools[0]!.execute("call-1", { title: "Host note", body: "Host note body", captured_text: "excerpt" }, undefined) as { isError?: boolean; content?: { text?: string }[] };
		assert.notEqual(saved.isError, true);
		assert.match(saved.content?.[0]?.text ?? "", /Host note/, "The tool must confirm the saved note.");
		const invalid = await teacher.tools[0]!.execute("call-2", { title: "  ", body: "x" }, undefined) as { isError?: boolean };
		assert.equal(invalid.isError, true, "Invalid arguments must be reported instead of being persisted.");

		let state = await host.call("notes", "notes.list", {}) as { notes: NoteRow[]; folders: FolderRow[] };
		assert.equal(state.notes.length, 1);
		assert.equal(state.notes[0]!.title, "Host note");
		assert.equal(state.notes[0]!.source.kind, "agent");
		assert.equal(state.notes[0]!.source.session_id, "chat-teacher", "The session id must come from the injected chat id.");
		assert.equal(state.notes[0]!.source.captured_text, "excerpt");
		assert.ok(notifications.some(item => item.pluginId === "notes" && item.topic === "notes-changed" && (item.data as { reason?: string } | undefined)?.reason === "save_note"),
			`The host must deliver the notes-changed notification: ${JSON.stringify(notifications)}`);

		// 经 host.call 完成笔记读写与文件夹操作。
		const created = await host.call("notes", "notes.create", { title: "Filed note", body: "Filed note body", source: { kind: "manual" } }) as { note: NoteRow };
		const folder = await host.call("notes", "notes.folder.create", { name: "Algebra" }) as { folder: FolderRow };
		assert.equal(folder.folder.name, "Algebra");
		await host.call("notes", "notes.update", { id: created.note.id, title: "Filed note", body: "Filed note body", folderId: folder.folder.id });
		state = await host.call("notes", "notes.list", {}) as { notes: NoteRow[]; folders: FolderRow[] };
		assert.equal(state.notes.length, 2);
		assert.equal(state.notes.find(note => note.id === created.note.id)?.folder_id, folder.folder.id, "The note must land in the chosen folder.");
		assert.equal(state.folders.length, 1);

		// AI 整理：fake 推理可用时给出对照稿，不直接改写正文。
		const refined = await host.call("notes", "notes.refine", { id: created.note.id }) as { original: string; refined: string };
		assert.equal(refined.original, "Filed note body", "The refine preview must keep the original body.");
		assert.match(refined.refined, /Refined body from the host fixture\./);
		assert.equal(dispatches.length, 1);
		assert.equal(dispatches[0]!.id, "cheap-model", "The cheap slot must win when it is configured.");
		assert.equal(dispatches[0]!.background, false, "A user-facing refine must not run in the background.");
		const userMessage = dispatches[0]!.context.messages[1];
		assert.equal(userMessage?.role, "user");
		assert.equal(userMessage?.content, "Filed note body");
		assert.equal(typeof (userMessage as { timestamp?: number }).timestamp, "number", "The refine request must carry a millisecond timestamp.");
		state = await host.call("notes", "notes.list", {}) as { notes: NoteRow[]; folders: FolderRow[] };
		assert.equal(state.notes.find(note => note.id === created.note.id)?.body, "Filed note body", "The refine preview must not change the body.");

		// cheap 槽位缺失但 defaults 存在：回退到默认模型，不静默降级。
		catalog = buildCatalog({ cheap: false });
		await host.call("notes", "notes.refine", { id: created.note.id });
		assert.equal(dispatches.length, 2);
		assert.equal(dispatches[1]!.id, "strong-model", "A missing cheap slot must fall back to the default model.");

		// 连接没有密钥：诚实报错，不调用模型，不改正文。
		catalog = buildCatalog({ key: false });
		await assert.rejects(() => host.call("notes", "notes.refine", { id: created.note.id }), /no API key/);
		assert.equal(dispatches.length, 2, "An unavailable model must not reach the provider.");
		state = await host.call("notes", "notes.list", {}) as { notes: NoteRow[]; folders: FolderRow[] };
		assert.equal(state.notes.find(note => note.id === created.note.id)?.body, "Filed note body", "An unavailable model must not change the body.");
		catalog = buildCatalog();

		// 导出：真实写出 exports/<fileName>.md，并给出完整落盘路径。
		const exported = await host.call("notes", "notes.export", { id: created.note.id }) as { path: string; markdown: string };
		assert.ok(fs.existsSync(exported.path), "The exported file must exist on disk.");
		assert.ok(exported.path.startsWith(pluginDataDirectory), "The exported file must live in the plugin data directory.");
		assert.match(fs.readFileSync(exported.path, "utf8"), /Filed note body/);

		// 停用：贡献清零，账本数据保留。
		await host.setEnabled("notes", false);
		assert.deepEqual(host.agentContributions({ chatId: "chat-teacher", agent: "teacher" }, []).tools, [], "A disabled plugin must contribute nothing.");
		const ledger = fs.readFileSync(path.join(pluginDataDirectory, "notes.jsonl"), "utf8").trim().split("\n");
		// 账本是追加式的：save_note、notes.create 与 notes.update 各留一行。
		assert.equal(ledger.length, 3, "The ledger must survive the plugin being disabled.");
		assert.ok(ledger.some(line => line.includes("Host note")), "The agent note must stay in the ledger.");
		assert.ok(ledger.some(line => line.includes("Filed note")), "The filed note must stay in the ledger.");

		// dispose 后用新宿主实例加载同一数据目录：笔记与文件夹完整恢复。
		await host.dispose();
		const notificationsAfter: PluginNotification[] = [];
		const restarted = createPluginHost({
			directory,
			appVersion: manifest.minAppVersion,
			onNotification: notification => { notificationsAfter.push(notification); },
			createServices(info) {
				const adapter = createPluginInference({ signal: info.signal, dataDirectory: info.dataDirectory }, {
					catalog: () => structuredClone(catalog),
					providerKeyPresent: () => true,
					engineForSpec: () => { throw new Error("Unexpected inference in the restart check"); },
				});
				return {
					learning: {} as PluginLearningData,
					inference: adapter.inference,
					agents: { dispose: async () => {} } as PluginAgentService,
					workers: { dispose: async () => {} } as PluginWorkerService,
					createBackgroundTool() { throw new Error("Unexpected background tool in the notes host test"); },
				};
			},
		});
		try {
			await restarted.setCommunityEnabled(true);
			await restarted.setEnabled("notes", true);
			assert.equal(restarted.list().find(plugin => plugin.id === "notes")?.status, "active");
			const restored = await restarted.call("notes", "notes.list", {}) as { notes: NoteRow[]; folders: FolderRow[] };
			assert.equal(restored.notes.length, 2, "Every note must come back after a restart.");
			assert.equal(restored.folders.length, 1, "Every folder must come back after a restart.");
			assert.equal(restored.folders[0]!.name, "Algebra");
			assert.ok(restored.notes.some(note => note.source.kind === "agent" && note.source.session_id === "chat-teacher"), "The agent note must come back with its provenance.");
		} finally {
			await restarted.dispose();
		}
	} finally {
		await host.dispose();
		globalThis.fetch = originalFetch;
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("notes 插件侧单元与场景测试全量通过", () => {
	// 直接运行插件包内的用例：插件 npm test 会先清空结果文件，根链路不允许这样做。
	// 父进程本身是 node:test 的子进程，会带着 NODE_TEST_CONTEXT；子进程里的 node --test
	// 见到它就判定为「递归调用」并跳过执行，所以必须先把它从子进程环境里去掉。
	const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test" };
	delete childEnv.NODE_TEST_CONTEXT;
	let output = "";
	try {
		// 显式指定 TAP reporter：node --test 的默认 reporter 随 Node 版本变化
		//（Node 22 管道输出为 tap，Node 26 起改为 spec，汇总行是「ℹ pass 19」），
		// 下面的 /# pass (\d+)/ 只认 TAP 的「# pass N」，
		// reporter 变了就会解析成 0，用例在插件侧全部通过时仍被判失败。
		output = execFileSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=8", "tests/backend.test.cjs", "tests/frontend.test.cjs"], {
			cwd: path.join(repositoryRoot, "plugins/notes"),
			maxBuffer: 32 * 1024 * 1024,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: childEnv,
		});
	} catch (error) {
		const failure = error as { stdout?: string; stderr?: string };
		assert.fail(`The notes plugin test suite failed:\n${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
	}
	// 子进程必须真的跑了用例：node --test 见到继承来的 NODE_TEST_CONTEXT 会静默跳过。
	assert.doesNotMatch(output, /skipping running files/, "The plugin test suite must actually run its cases.");
	const passed = Number(/# pass (\d+)/.exec(output)?.[1] ?? 0);
	assert.ok(passed >= 18, `The plugin test suite must pass all of its cases: ${output}`);

	// 插件侧的 18 个用例 ID 必须出现在合并后的 OpenLogos 结果文件里。
	const pluginCaseIds = [
		"UT-S01-01", "UT-S01-02", "UT-S01-03", "UT-S01-04", "UT-S01-05", "UT-S01-06", "UT-S01-07", "UT-S01-08",
		"UT-S01-09", "UT-S01-10", "UT-S01-11", "UT-S01-12", "UT-S01-13",
		"ST-S01-01", "ST-S01-02", "ST-S01-03", "ST-S01-04", "ST-S01-05",
	];
	const resultPath = path.join(repositoryRoot, "logos/resources/verify/test-results.jsonl");
	const rows = fs.readFileSync(resultPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { id: string; status: string });
	for (const id of pluginCaseIds) {
		const row = rows.find(item => item.id === id);
		assert.ok(row, `The plugin case ${id} must be reported to the OpenLogos result file.`);
		assert.equal(row!.status, "pass", `The plugin case ${id} must pass.`);
	}
});
