import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// 仓库根目录：从本文件位置推导，不依赖进程工作目录。
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Notes 插件已迁出本仓库：联调测试到它的源码仓库读取构建输入，缺省到本仓库的同级目录找。
const SIBLING_PLUGIN_DIRECTORY = "learnharness-note-plugin";

// 本进程创建过的临时目录：进程退出时统一清理（退出回调里只能用同步 API）。
const temporaryRoots: string[] = [];
process.on("exit", () => {
	for (const directory of temporaryRoots) {
		try {
			fs.rmSync(directory, { recursive: true, force: true });
		} catch {
			// 退出阶段的清理失败不再抛错：测试结论此时已经落定。
		}
	}
});

/** 插件源码仓库的判据：manifest.json 与构建脚本同时存在。 */
function isPluginRoot(directory: string): boolean {
	return fs.existsSync(path.join(directory, "manifest.json")) && fs.existsSync(path.join(directory, "scripts", "build.mjs"));
}

/**
 * 定位插件源码仓库。
 * 先取环境变量 LEARNHARNESS_NOTES_PLUGIN_DIR（绝对路径），否则取本仓库的同级目录。
 * 找不到时不抛错：调用方据此把用例登记为跳过——fork 的 CI 没有插件检出，不能因此失败。
 */
function locatePlugin(): { root: string | null; unavailable: string | null } {
	const configured = process.env.LEARNHARNESS_NOTES_PLUGIN_DIR?.trim();
	if (configured) {
		const candidate = path.resolve(configured);
		return isPluginRoot(candidate)
			? { root: candidate, unavailable: null }
			: { root: null, unavailable: `LEARNHARNESS_NOTES_PLUGIN_DIR points at ${candidate}, which has no manifest.json or scripts/build.mjs.` };
	}
	const sibling = path.join(path.dirname(repositoryRoot), SIBLING_PLUGIN_DIRECTORY);
	if (isPluginRoot(sibling)) return { root: sibling, unavailable: null };
	return {
		root: null,
		unavailable: `Notes plugin checkout not found. Set LEARNHARNESS_NOTES_PLUGIN_DIR or clone dorname/learnharness-note-plugin next to this repository (expected at ${sibling}).`,
	};
}

const location = locatePlugin();
/** 插件源码仓库的根目录；找不到时为 null。 */
export const notesPluginRoot: string | null = location.root;
/** 插件源码仓库不可用的原因；可用时为 null。 */
export const notesPluginUnavailable: string | null = location.unavailable;

/** 插件源码仓库不可用时抛错并写明原因。 */
function requirePluginRoot(): string {
	if (!notesPluginRoot) throw new Error(notesPluginUnavailable ?? "Notes plugin checkout not found.");
	return notesPluginRoot;
}

type TestCaseFn = (context?: never) => unknown;
type TestRegistrar = (name: string, options?: { skip?: boolean | string }, fn?: TestCaseFn) => unknown;
type Reporter = { reported: (testFn: TestRegistrar, id: string, name: string, fn: TestCaseFn) => void };

/**
 * 取得 OpenLogos 上报器：插件仓库可用时就是插件自带的 reporter（与插件包内用例共用同一份结果文件）；
 * 不可用时返回替身，把每个用例登记为跳过并写明原因。
 *
 * 插件的 reporter 靠环境变量 OPENLOGOS_PROJECT_ROOT 认出结果文件的归属项目：从本仓库的测试进程加载它时，
 * 它按自身位置向上找不到本仓库，不指定就会静默不落盘。所以先指定，再加载。
 */
function createReporter(): Reporter {
	if (notesPluginRoot) {
		process.env.OPENLOGOS_PROJECT_ROOT = repositoryRoot;
		return require(path.join(notesPluginRoot, "tests", "reporter.cjs")) as Reporter;
	}
	const skip = notesPluginUnavailable ?? "Notes plugin checkout not found.";
	return {
		reported: (testFn, _id, name) => { testFn(name, { skip }, () => {}); },
	};
}

/** 上报器：按 OpenLogos 用例 ID 包装一个 node:test 用例；插件仓库不可用时登记为跳过。 */
export const reported: Reporter["reported"] = createReporter().reported;

/** 子进程环境：去掉继承的 NODE_TEST_CONTEXT——node --test 见到它就判定递归调用并静默跳过执行。 */
function childEnvironment(): NodeJS.ProcessEnv {
	const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test" };
	delete childEnv.NODE_TEST_CONTEXT;
	return childEnv;
}

/** 在系统临时目录复制插件的构建输入（src/、scripts/build.mjs、manifest.json），返回副本目录。 */
function copyPluginInputs(): string {
	const pluginRoot = requirePluginRoot();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-notes-plugin-"));
	temporaryRoots.push(root);
	fs.cpSync(path.join(pluginRoot, "src"), path.join(root, "src"), { recursive: true });
	fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
	fs.copyFileSync(path.join(pluginRoot, "scripts", "build.mjs"), path.join(root, "scripts", "build.mjs"));
	fs.copyFileSync(path.join(pluginRoot, "manifest.json"), path.join(root, "manifest.json"));
	return root;
}

/**
 * 在系统临时目录里新鲜构建 notes 插件，返回全新构建产物的 dist 目录路径。
 *
 * 之所以不就地构建：`tsx --test` 会并发运行多个测试文件，就地构建会互相删写同一个目录；
 * 插件仓库残留的陈旧产物还会掩盖源码变更。本仓库的测试既不读取也不写入插件仓库的 dist。
 */
export function buildNotesDist(): string {
	const root = copyPluginInputs();
	execFileSync(process.execPath, ["scripts/build.mjs"], {
		cwd: root,
		env: childEnvironment(),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return path.join(root, "dist");
}

/**
 * 在系统临时目录的插件副本里运行插件包内的用例，返回 TAP 输出。
 *
 * 插件副本里没有依赖：界面测试用的 linkedom 经 NODE_PATH 由本仓库的 node_modules 提供。
 * 子进程带 OPENLOGOS_PROJECT_ROOT=<本仓库根目录>：插件的上报器据此把用例结果写进本仓库的结果文件。
 */
export function runNotesPluginTests(): string {
	const pluginRoot = requirePluginRoot();
	const dependencies = path.join(repositoryRoot, "node_modules");
	if (!fs.existsSync(path.join(dependencies, "linkedom"))) {
		throw new Error("The plugin test suite needs linkedom from this repository's node_modules; run npm install here first.");
	}
	const root = copyPluginInputs();
	fs.cpSync(path.join(pluginRoot, "tests"), path.join(root, "tests"), { recursive: true });
	const childEnv = childEnvironment();
	childEnv.OPENLOGOS_PROJECT_ROOT = repositoryRoot;
	childEnv.NODE_PATH = [dependencies, childEnv.NODE_PATH ?? ""].filter(Boolean).join(path.delimiter);
	// 显式指定 TAP reporter：node --test 的默认 reporter 随 Node 版本变化（Node 26 起为 spec），
	// 调用方按 TAP 的「# pass N」汇总行取通过数。
	return execFileSync(
		process.execPath,
		["--test", "--test-reporter=tap", "--test-concurrency=8", "tests/backend.test.cjs", "tests/frontend.test.cjs"],
		{ cwd: root, maxBuffer: 32 * 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: childEnv },
	);
}
