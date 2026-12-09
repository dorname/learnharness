import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildNotesDist } from "./notes-build.ts";

const require = createRequire(import.meta.url);
// OpenLogos 上报器：与插件包内用例共用同一份结果文件（logos/resources/verify/test-results.jsonl）。
const { reported } = require("../plugins/notes/tests/reporter.cjs") as {
	reported: (testFn: typeof test, id: string, name: string, fn: () => Promise<void>) => void;
};

// 仓库根目录：从测试文件位置推导，不依赖进程工作目录。
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 插件根目录：源 manifest 与构建输入都在这里。
const pluginRoot = path.join(repositoryRoot, "plugins", "notes");
// 本文件共享的一份新鲜构建产物：模块加载时构建一次，文件内用例共用。
export const sharedNotesDist = buildNotesDist();
// 新鲜 dist 必须齐备的构建产物文件。
const DIST_FILES = ["manifest.json", "main.js", "backend.cjs", "store.cjs", "styles.css"] as const;

// 另起子进程（tsx 加载 tests/notes-build.ts）构建一次并打印返回路径：
// 子进程退出后，它的临时目录必须已经被清理，不得残留。
function buildInChildProcess(): string {
	const scriptDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-notes-build-child-"));
	const scriptPath = path.join(scriptDirectory, "print-dist.ts");
	// 脚本放在系统临时目录，用绝对路径导入仓库内的构建辅助。
	fs.writeFileSync(
		scriptPath,
		`import { buildNotesDist } from ${JSON.stringify(path.join(repositoryRoot, "tests", "notes-build.ts"))};\n` +
			`console.log("NOTES_DIST=" + buildNotesDist());\n`,
	);
	// 子进程环境必须去掉继承的 NODE_TEST_CONTEXT：node --test 见到它就判定递归调用并跳过执行。
	const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test" };
	delete childEnv.NODE_TEST_CONTEXT;
	try {
		const output = execFileSync(
			process.execPath,
			[path.join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs"), scriptPath],
			{ cwd: repositoryRoot, env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
		const line = output.split("\n").find(item => item.startsWith("NOTES_DIST="));
		assert.ok(line, `The child process must print the fresh dist path:\n${output}`);
		return line.slice("NOTES_DIST=".length).trim();
	} finally {
		fs.rmSync(scriptDirectory, { recursive: true, force: true });
	}
}

reported(test, "UT-S02-12", "测试链路新鲜构建", async () => {
	const first = buildNotesDist();
	const second = buildNotesDist();
	const workspaceDist = path.join(pluginRoot, "dist");

	// 返回路径位于系统临时目录下，且不等于仓库里的 plugins/notes/dist。
	for (const dist of [first, second, sharedNotesDist]) {
		assert.ok(dist.startsWith(os.tmpdir()), `The fresh dist must live in the system temp directory: ${dist}`);
		assert.notEqual(dist, workspaceDist, "The fresh dist must not be the workspace dist.");
	}
	assert.notEqual(first, second, "Each fresh build must produce its own directory.");

	// 构建产物齐备：五个文件都在，manifest.json 与源 manifest 同字节（id 仍是 notes）。
	const sourceManifest = fs.readFileSync(path.join(pluginRoot, "manifest.json"));
	for (const dist of [first, second, sharedNotesDist]) {
		for (const file of DIST_FILES) {
			assert.ok(fs.existsSync(path.join(dist, file)), `The fresh dist must contain ${file}: ${dist}`);
		}
		assert.ok(
			fs.readFileSync(path.join(dist, "manifest.json")).equals(sourceManifest),
			"The fresh manifest must be byte-identical to the source manifest.",
		);
		const manifest = JSON.parse(fs.readFileSync(path.join(dist, "manifest.json"), "utf8")) as { id: string };
		assert.equal(manifest.id, "notes", "The fresh manifest must keep the core plugin id.");
		// backend.cjs 必须能被真实 require，并导出 activate。
		const backend = require(path.join(dist, "backend.cjs")) as { activate?: unknown };
		assert.equal(typeof backend.activate, "function", "The fresh backend must export activate().");
	}

	// 两次新鲜构建的五个文件逐字节相同。
	for (const file of DIST_FILES) {
		assert.ok(
			fs.readFileSync(path.join(first, file)).equals(fs.readFileSync(path.join(second, file))),
			`The two fresh builds must be byte-identical: ${file}`,
		);
	}

	// 子进程另行构建一次：子进程退出后它的临时目录不得残留。
	const childDist = buildInChildProcess();
	assert.ok(childDist.startsWith(os.tmpdir()), `The child dist must live in the system temp directory: ${childDist}`);
	assert.ok(!fs.existsSync(childDist), `The child process must not leave its temp directory behind: ${childDist}`);
});
