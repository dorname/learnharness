import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 仓库根目录：从本文件位置推导，不依赖进程工作目录。
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 插件根目录：构建输入（src/、scripts/build.mjs、manifest.json）都在这里。
const pluginRoot = path.join(repositoryRoot, "plugins", "notes");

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

/**
 * 在系统临时目录里新鲜构建 notes 插件，返回全新构建产物的 dist 目录路径。
 *
 * 之所以不就地构建（功能规格 §八）：`tsx --test` 会并发运行多个测试文件，
 * 就地构建会互相删写同一个目录；工作区残留的陈旧产物还会掩盖源码变更。
 */
export function buildNotesDist(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-notes-dist-"));
	temporaryRoots.push(root);
	// 构建输入：src/ 递归复制，scripts/build.mjs 与 manifest.json 逐文件复制。
	fs.cpSync(path.join(pluginRoot, "src"), path.join(root, "src"), { recursive: true });
	fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
	fs.copyFileSync(path.join(pluginRoot, "scripts", "build.mjs"), path.join(root, "scripts", "build.mjs"));
	fs.copyFileSync(path.join(pluginRoot, "manifest.json"), path.join(root, "manifest.json"));
	// 子进程环境必须去掉继承的 NODE_TEST_CONTEXT：node --test 见到它
	// 就判定为递归调用并静默跳过执行。
	const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test" };
	delete childEnv.NODE_TEST_CONTEXT;
	execFileSync(process.execPath, ["scripts/build.mjs"], {
		cwd: root,
		env: childEnv,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return path.join(root, "dist");
}
