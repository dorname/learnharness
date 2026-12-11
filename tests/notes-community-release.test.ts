import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import coreIds from "../core-plugins.json";
import { COMMUNITY_FEED_URL, COMMUNITY_README_MARKDOWN_LIMIT, communityRepositoryFile, parseCommunityFeed, parseCommunityReadme, REPOSITORY_PATTERN } from "../src/core/community-catalog.ts";
import type { PluginAgentService } from "../src/core/plugin-agents.ts";
import type { PluginWorkerService } from "../src/core/plugin-workers.ts";
import { parsePluginManifest, type PluginInference, type PluginLearningData } from "../src/core/plugins.ts";
import { createCommunityPluginCatalog } from "../src/server/community-plugin-catalog.ts";
import { readCommunityPluginZip } from "../src/server/community-plugin-zip.ts";
import { communityReadmeReferences } from "../src/server/community-readme-references.ts";
import { createPluginHost } from "../src/server/plugin-host.ts";
import { checkCommunityRelease } from "../scripts/check-community-plugin.ts";
import { buildNotesDist, notesPluginRoot, reported as reportCase } from "./notes-build.ts";

const require = createRequire(import.meta.url);
// OpenLogos 上报器：与插件包内用例共用同一份结果文件（logos/resources/verify/test-results.jsonl）。
// Notes 插件已迁出本仓库，测试从它的源码仓库取打包器、发布配置与发布材料；找不到时用例整组跳过。
const reported = reportCase as unknown as (testFn: typeof test, id: string, name: string, fn: (context: TestContext) => Promise<void>) => void;

// 仓库根目录：从测试文件位置推导，不依赖进程工作目录。
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 插件根目录：源 manifest、发布配置与打包器都在插件仓库里；找不到时为空串（此时用例已被登记为跳过）。
const pluginRoot = notesPluginRoot ?? "";
// 打包器的命令行入口。
const packagerScript = path.join(pluginRoot, "scripts", "package-community.mjs");
// 打包器的导出函数：找不到插件仓库时调用即抛错。
const packageCommunity = notesPluginRoot
	? ((await import(pathToFileURL(packagerScript).href)) as {
			packageCommunity: (input: { dist: string; config: Record<string, string> }) => PackagedRelease;
		}).packageCommunity
	: () => { throw new Error("Notes plugin checkout not found."); };
// 本文件共享的一份新鲜构建产物：模块加载时构建一次，文件内用例共用。
const sharedNotesDist = notesPluginRoot ? buildNotesDist() : "";
// 新鲜 dist 必须齐备的构建产物文件。
const DIST_FILES = ["manifest.json", "main.js", "backend.cjs", "store.cjs", "styles.css"] as const;
// 发布配置：插件仓库的 community-release.json；找不到插件仓库时给一份占位，用例不会用到它。
const releaseConfig = notesPluginRoot
	? (JSON.parse(fs.readFileSync(path.join(notesPluginRoot, "community-release.json"), "utf8")) as {
			id: string; repository: string; author: string; tagPrefix: string;
		})
	: { id: "notes-community", repository: "", author: "", tagPrefix: "v" };
// 宿主保留的核心插件 ID 集合：取自 core-plugins.json。
const corePluginIds: readonly string[] = coreIds;
// 根 package.json 的版本号：宿主当前基线版本。
const appVersion = (JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8")) as { version: string }).version;

// 推理替身：本场景的用例不触发任何模型调用。
const stubInference = {
	catalog: async () => { throw new Error("Unexpected inference call in the community release test"); },
	complete: async () => { throw new Error("Unexpected inference call in the community release test"); },
	stream: async function* () { throw new Error("Unexpected inference call in the community release test"); },
} as unknown as PluginInference;

/**
 * 临时目录：所有测试数据只写系统临时目录，绝不触碰仓库。
 * 目录在用例结束时由 t.after 清理，避免每次运行向系统临时目录遗留几十 MiB。
 */
function makeTempDirectory(t: TestContext, prefix: string): string {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => {
		fs.rmSync(directory, { recursive: true, force: true });
	});
	return directory;
}

/** 把一份新鲜 dist 复制到指定目录，用于构造「伪 dist」。 */
function copyDist(target: string): string {
	fs.mkdirSync(target, { recursive: true });
	for (const entry of fs.readdirSync(sharedNotesDist, { withFileTypes: true })) {
		if (entry.isDirectory()) fs.cpSync(path.join(sharedNotesDist, entry.name), path.join(target, entry.name), { recursive: true });
		else if (entry.isFile()) fs.copyFileSync(path.join(sharedNotesDist, entry.name), path.join(target, entry.name));
	}
	return target;
}

/** 成员名的码点升序排序：ZIP 内的成员顺序即此顺序。 */
const byCodePoint = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** 收集 dist 根普通文件与 assets/ 子树的文件名（码点升序）。 */
function expectedMemberNames(dist: string): string[] {
	const names: string[] = [];
	const walk = (relative: string) => {
		for (const entry of fs.readdirSync(relative ? path.join(dist, relative) : dist, { withFileTypes: true })) {
			const name = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.isDirectory()) { walk(name); continue; }
			if (entry.isFile()) names.push(name);
		}
	};
	walk("");
	return names.sort(byCodePoint);
}

/** 打包一次（纯函数入口，不写磁盘）。 */
function packageRelease(): PackagedRelease {
	return packageCommunity({ dist: sharedNotesDist, config: releaseConfig }) as unknown as PackagedRelease;
}

/** 以子进程运行打包器命令行，返回退出码与标准输出/错误。 */
function runPackager(args: string[], cwd: string = repositoryRoot) {
	// 子进程环境必须去掉继承的 NODE_TEST_CONTEXT：node --test 见到它就判定递归调用并跳过执行。
	const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test" };
	delete childEnv.NODE_TEST_CONTEXT;
	const result = spawnSync(process.execPath, [packagerScript, ...args], { cwd, env: childEnv, encoding: "utf8" });
	return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * 以子进程运行仓库内的合规自检脚本：process.execPath 加本地 tsx 的 CLI 入口，
 * 不用 npx（可能联网安装），全程不触网。
 */
function runSelfCheck(args: string[]) {
	const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test" };
	delete childEnv.NODE_TEST_CONTEXT;
	const result = spawnSync(
		process.execPath,
		[path.join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs"), path.join(repositoryRoot, "scripts", "check-community-plugin.ts"), ...args],
		{ cwd: repositoryRoot, env: childEnv, encoding: "utf8" },
	);
	return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** 读一份发布清单（测试内改写用）。 */
function readReleaseManifest(manifestPath: string): Record<string, any> {
	return JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, any>;
}

/** 写回一份发布清单（保持 2 空格缩进与末尾换行）。 */
function writeReleaseManifest(manifestPath: string, manifest: Record<string, any>): void {
	fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

type ReleaseMaterial = {
	root: string; base: string; version: string;
	manifestPath: string; zipPath: string; dist: string; sourceManifestPath: string;
};

/**
 * 自检夹具：在临时目录里产出一份能通过自检的发布材料。
 * 源 manifest 位于 dist 的上一级目录，打包器写出的 sourceManifest 相对输出目录指向它。
 */
function releaseMaterial(t: TestContext): ReleaseMaterial {
	const root = makeTempDirectory(t, "lh-notes-selfcheck-");
	const base = path.join(root, "base");
	const dist = copyDist(path.join(base, "dist"));
	fs.copyFileSync(path.join(pluginRoot, "manifest.json"), path.join(base, "manifest.json"));
	const out = path.join(base, "out");
	const run = runPackager(["--dist", dist, "--out", out]);
	assert.equal(run.status, 0, `The packager must succeed: ${run.stderr}`);
	const version = (JSON.parse(fs.readFileSync(path.join(pluginRoot, "manifest.json"), "utf8")) as { version: string }).version;
	return {
		root, base, version,
		manifestPath: path.join(out, "release-manifest.json"),
		zipPath: path.join(out, `notes-community-${version}.zip`),
		dist,
		sourceManifestPath: path.join(base, "manifest.json"),
	};
}

/** 复制一份发布材料作变体用：目录结构不变，清单里的相对路径仍然有效。 */
function copyMaterial(material: ReleaseMaterial, key: string): ReleaseMaterial {
	const root = path.join(material.root, "variants", key);
	fs.mkdirSync(path.dirname(root), { recursive: true });
	fs.cpSync(material.base, root, { recursive: true });
	return {
		root, base: root, version: material.version,
		manifestPath: path.join(root, "out", "release-manifest.json"),
		zipPath: path.join(root, "out", `notes-community-${material.version}.zip`),
		dist: path.join(root, "dist"),
		sourceManifestPath: path.join(root, "manifest.json"),
	};
}

/** 测试内自备的最小 ZIP 写入辅助：写出 stored 的 ZIP，包内 manifest 保持原 id 不变。 */
function minimalZip(entries: [string, string][]): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const [name, value] of entries) {
		const filename = Buffer.from(name, "utf8");
		const payload = Buffer.from(value, "utf8");
		const checksum = crc32(payload);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
		local.writeUInt16LE(0, 10); local.writeUInt16LE(0x0021, 12);
		local.writeUInt32LE(checksum, 14); local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(payload.length, 22);
		local.writeUInt16LE(filename.length, 26); local.writeUInt16LE(0, 28);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0, 8); central.writeUInt16LE(0, 10); central.writeUInt16LE(0, 12); central.writeUInt16LE(0x0021, 14);
		central.writeUInt32LE(checksum, 16); central.writeUInt32LE(payload.length, 20); central.writeUInt32LE(payload.length, 24);
		central.writeUInt16LE(filename.length, 28); central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32);
		central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36); central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
		central.writeUInt32LE(offset, 42);
		locals.push(local, filename, payload); centrals.push(central, filename);
		offset += local.length + filename.length + payload.length;
	}
	const central = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
	end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
	return Buffer.concat([...locals, central, end]);
}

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

type ReleaseListing = {
	id: string; name: string; author: string; description: string; repository: string;
	releases: { version: string; apiVersion: number; minAppVersion: string; publishedAt: string; tag: string; asset: string; sha256: string; readme?: { commit: string; path: string } }[];
};

type PackagedRelease = {
	zip: Buffer;
	manifest: Record<string, any>;
	listing: ReleaseListing;
	files: { name: string; bytes: number; sha256: string }[];
};

/** 社区安装链夹具：真实宿主 + 真实目录服务 + 注入的 fake fetch（全程禁止真实网络）。 */
function communityFixture(t: TestContext, options: { withCore?: boolean } = {}) {
	const root = makeTempDirectory(t, "lh-notes-community-");
	const directory = path.join(root, "plugins");
	const coreDirectory = path.join(root, "core-plugins");
	const coreDataDirectory = path.join(root, "core-plugin-data");
	fs.mkdirSync(directory, { recursive: true });
	if (options.withCore) {
		// 核心 notes：把新鲜构建产物平铺复制到 <core>/notes/（核心包形态）。
		const coreNotes = path.join(coreDirectory, "notes");
		fs.mkdirSync(coreNotes, { recursive: true });
		for (const name of DIST_FILES) fs.copyFileSync(path.join(sharedNotesDist, name), path.join(coreNotes, name));
	}
	const dataDirectories = new Map<string, string>();
	const packaged = packageRelease();
	let asset: Buffer = packaged.zip;
	let listing: ReleaseListing = packaged.listing as ReleaseListing;
	// pinned README 的原文：只有 listing 声明了 readme 源时才会被取用。
	let readmeMarkdown: string | null = null;
	const fetched: string[] = [];
	const host = createPluginHost({
		directory,
		appVersion,
		...(options.withCore ? { core: { directory: coreDirectory, dataDirectory: coreDataDirectory, ids: ["notes"] } } : {}),
		createServices(info) {
			dataDirectories.set(info.manifest.id, info.dataDirectory);
			return {
				learning: {} as PluginLearningData,
				inference: stubInference,
				agents: { dispose: async () => {} } as PluginAgentService,
				workers: { dispose: async () => {} } as PluginWorkerService,
				createBackgroundTool() { throw new Error("Unexpected background tool in the community release test"); },
			};
		},
	});
	const assetUrl = (entry: ReleaseListing) =>
		`https://github.com/${entry.repository}/releases/download/${entry.releases[0]!.tag}/${entry.releases[0]!.asset}`;
	const catalog = createCommunityPluginCatalog({
		appVersion,
		coreIds: corePluginIds,
		getHost: async () => { await host.initialize(); return host; },
		fetch: async (input, requestOptions) => {
			const url = String(input);
			fetched.push(url);
			assert.equal(requestOptions?.credentials, "omit");
			assert.equal(requestOptions?.redirect, "manual");
			if (url === COMMUNITY_FEED_URL) return Response.json({ schemaVersion: 1, plugins: [listing] });
			// pinned README：listing 声明了 readme 源时按仓库原始路径取用。
			const readmeSource = listing.releases[0]?.readme;
			if (readmeSource && url === communityRepositoryFile(listing.repository, readmeSource.commit, readmeSource.path)) {
				assert.ok(readmeMarkdown !== null, "The pinned README must be served from the repository.");
				return new Response(readmeMarkdown);
			}
			if (url === assetUrl(listing)) return new Response(new Uint8Array(asset));
			throw new Error(`Unexpected network request in the community release test: ${url}`);
		},
	});
	const request = () => new Request("http://localhost/api/plugin-catalog");
	t.after(async () => {
		await host.dispose();
		fs.rmSync(root, { recursive: true, force: true });
	});
	return {
		host, directory, root, coreDirectory, coreDataDirectory, dataDirectories, fetched,
		setAsset(value: Buffer) { asset = value; },
		setListing(value: ReleaseListing) { listing = value; },
		setReadmeMarkdown(value: string | null) { readmeMarkdown = value; },
		async browse() {
			const response = await catalog.list(request());
			return { status: response.status, body: await response.json() as { offers: { listing: ReleaseListing; release: { sha256: string } | null; action: string | null }[] } };
		},
		async readme() {
			const sha256 = listing.releases[0]!.sha256;
			const response = await catalog.readme(releaseConfig.id, new Request(`${request().url}/${releaseConfig.id}?sha256=${sha256}`));
			return { status: response.status, body: await response.json() as { markdown: string; images?: string[] } };
		},
		async install() {
			// 安装请求带的是 listing 里的校验和（Browse 展示的正是它），不是本地算的。
			const sha256 = listing.releases[0]!.sha256;
			const response = await catalog.install(releaseConfig.id, new Request(request(), { method: "POST", body: JSON.stringify({ action: "Install", sha256 }) }));
			return { status: response.status, body: await response.json() as { error?: string } };
		},
		async uninstall() {
			// 卸载请求带当前构建的 revision 与源码仓库。
			const revision = host.list().find(plugin => plugin.id === releaseConfig.id)?.revision ?? "";
			const response = await catalog.uninstall(releaseConfig.id, new Request(request(), { method: "DELETE", body: JSON.stringify({ revision, repository: releaseConfig.repository }) }));
			return { status: response.status, body: await response.json() as { error?: string } };
		},
	};
}

reported(test, "UT-S02-12", "测试链路新鲜构建", async () => {
	const first = buildNotesDist();
	const second = buildNotesDist();
	const checkoutDist = path.join(pluginRoot, "dist");

	// 返回路径位于系统临时目录下，且不等于插件仓库的 dist。
	for (const dist of [first, second, sharedNotesDist]) {
		assert.ok(dist.startsWith(os.tmpdir()), `The fresh dist must live in the system temp directory: ${dist}`);
		assert.notEqual(dist, checkoutDist, "The fresh dist must not be the plugin checkout's dist.");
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
		assert.equal(manifest.id, "notes", "The fresh manifest must keep the source manifest id.");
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

reported(test, "UT-S02-01", "包成员与构建产物同源", async () => {
	const packaged = packageRelease();
	const expected = expectedMemberNames(sharedNotesDist);

	// 宿主读取器必须接受这个包，并给出同样的成员集合与顺序。
	const files = readCommunityPluginZip(packaged.zip, releaseConfig.id);
	assert.deepEqual([...files.keys()], expected, "The package members must be the dist root files and the assets subtree.");
	assert.deepEqual(packaged.files.map(item => item.name), expected, "The reported file list must follow the member order.");

	// 除 manifest.json 外，每个成员与 dist 同名文件逐字节相等。
	for (const [name, bytes] of files) {
		if (name === "manifest.json") continue;
		assert.ok(bytes.equals(fs.readFileSync(path.join(sharedNotesDist, name))), `The member ${name} must be byte-identical to the build output.`);
	}
	// manifest.json 是改写后的那份：id 已是社区 ID，其余键与源一致。
	const manifest = JSON.parse(files.get("manifest.json")!.toString("utf8")) as Record<string, unknown>;
	const source = JSON.parse(fs.readFileSync(path.join(sharedNotesDist, "manifest.json"), "utf8")) as Record<string, unknown>;
	assert.equal(manifest.id, releaseConfig.id);
	assert.deepEqual(Object.keys(manifest), Object.keys(source));
	for (const key of Object.keys(source)) if (key !== "id") assert.equal(manifest[key], source[key]);
});

reported(test, "UT-S02-02", "ZIP 原始结构字段确定", async () => {
	const packaged = packageRelease();
	const zip = packaged.zip;
	const members = packaged.files;
	// 每个成员的应有内容：manifest.json 是改写后的那份，其余与构建产物同字节。
	const contents = new Map<string, Buffer>();
	for (const member of members) {
		contents.set(member.name, member.name === "manifest.json"
			? Buffer.from(`${JSON.stringify(packaged.manifest, null, 2)}\n`, "utf8")
			: fs.readFileSync(path.join(sharedNotesDist, member.name)));
	}

	// EOCD：末尾 22 字节，条目数等于成员数，comment 长度为 0。
	const end = zip.length - 22;
	assert.ok(end >= 0, "The archive must have an end-of-central-directory record.");
	assert.equal(zip.readUInt32LE(end), 0x06054b50);
	assert.equal(zip.readUInt16LE(end + 4), 0, "The disk number must be 0.");
	assert.equal(zip.readUInt16LE(end + 6), 0, "The central directory disk must be 0.");
	assert.equal(zip.readUInt16LE(end + 8), members.length);
	assert.equal(zip.readUInt16LE(end + 10), members.length);
	assert.equal(zip.readUInt16LE(end + 20), 0, "The archive comment length must be 0.");
	const centralSize = zip.readUInt32LE(end + 12);
	const centralOffset = zip.readUInt32LE(end + 16);
	assert.equal(centralOffset + centralSize, end, "The central directory must follow the data area.");
	assert.equal(zip.length, end + 22, "The archive must end with the end-of-central-directory record.");

	let cursor = centralOffset;
	let expectedOffset = 0;
	for (const member of members) {
		const name = Buffer.from(member.name, "utf8");
		const content = contents.get(member.name)!;
		// central directory 记录：字段全部固定。
		assert.equal(zip.readUInt32LE(cursor), 0x02014b50);
		assert.equal(zip.readUInt16LE(cursor + 4), 0x0314, "The version made by must be 0x0314.");
		assert.equal(zip.readUInt16LE(cursor + 6), 20);
		assert.equal(zip.readUInt16LE(cursor + 8), 0, "The general purpose flags must be 0.");
		assert.equal(zip.readUInt16LE(cursor + 10), 0, "The compression method must be stored.");
		assert.equal(zip.readUInt16LE(cursor + 12), 0x0000, "The modification time must be fixed.");
		assert.equal(zip.readUInt16LE(cursor + 14), 0x0021, "The modification date must be fixed.");
		assert.equal(zip.readUInt32LE(cursor + 16), crc32(content), "The stored CRC must match the member content.");
		assert.equal(zip.readUInt32LE(cursor + 20), content.length, "The compressed size must equal the uncompressed size.");
		assert.equal(zip.readUInt32LE(cursor + 24), content.length);
		assert.equal(zip.readUInt16LE(cursor + 28), name.length);
		assert.equal(zip.readUInt16LE(cursor + 30), 0, "The extra field length must be 0.");
		assert.equal(zip.readUInt16LE(cursor + 32), 0, "The file comment length must be 0.");
		assert.equal(zip.readUInt16LE(cursor + 34), 0, "The disk number start must be 0.");
		assert.equal(zip.readUInt16LE(cursor + 36), 0, "The internal file attributes must be 0.");
		assert.equal(zip.readUInt32LE(cursor + 38), (0o100644 << 16) >>> 0, "The external file attributes must be a Unix 0644 regular file.");
		const localOffset = zip.readUInt32LE(cursor + 42);
		// local header：同样全部固定。
		assert.equal(zip.readUInt32LE(localOffset), 0x04034b50);
		assert.equal(zip.readUInt16LE(localOffset + 4), 20);
		assert.equal(zip.readUInt16LE(localOffset + 6), 0, "The general purpose flags must be 0 (no data descriptor).");
		assert.equal(zip.readUInt16LE(localOffset + 8), 0, "The compression method must be stored.");
		assert.equal(zip.readUInt16LE(localOffset + 10), 0x0000);
		assert.equal(zip.readUInt16LE(localOffset + 12), 0x0021);
		assert.equal(zip.readUInt32LE(localOffset + 14), crc32(content));
		assert.equal(zip.readUInt32LE(localOffset + 18), content.length);
		assert.equal(zip.readUInt32LE(localOffset + 22), content.length);
		assert.equal(zip.readUInt16LE(localOffset + 26), name.length);
		assert.equal(zip.readUInt16LE(localOffset + 28), 0, "The extra field length must be 0.");
		assert.ok(!member.name.endsWith("/"), "The archive must not contain directory entries.");
		// 数据区自偏移 0 起连续无缝排列。
		assert.equal(localOffset, expectedOffset, "The data area must be contiguous.");
		expectedOffset = localOffset + 30 + name.length + content.length;
		cursor += 46 + name.length;
	}
	assert.equal(cursor, end, "The central directory must hold exactly one record per member.");
	assert.equal(expectedOffset, centralOffset, "The central directory must start right after the data area.");
});

reported(test, "UT-S02-03", "包内 manifest 仅 id 被改写", async t => {
	const sourceManifestPath = path.join(pluginRoot, "manifest.json");
	const corePluginsPath = path.join(repositoryRoot, "core-plugins.json");
	const before = {
		manifest: createHash("sha256").update(fs.readFileSync(sourceManifestPath)).digest("hex"),
		core: createHash("sha256").update(fs.readFileSync(corePluginsPath)).digest("hex"),
	};

	// 以子进程运行打包器命令行：--dist 与 --out 都指向系统临时目录。
	const output = makeTempDirectory(t, "lh-notes-manifest-out-");
	const result = runPackager(["--dist", sharedNotesDist, "--out", output]);
	assert.equal(result.status, 0, `The packager must succeed: ${result.stderr}`);

	const version = (JSON.parse(fs.readFileSync(path.join(sharedNotesDist, "manifest.json"), "utf8")) as { version: string }).version;
	const zip = fs.readFileSync(path.join(output, `notes-community-${version}.zip`));
	const packed = readCommunityPluginZip(zip, releaseConfig.id);
	const packedText = packed.get("manifest.json")!.toString("utf8");
	const packedManifest = JSON.parse(packedText) as Record<string, unknown>;
	const source = JSON.parse(fs.readFileSync(sourceManifestPath, "utf8")) as Record<string, unknown>;

	// 只有 id 被改写；其余字段逐字段相等且键顺序相同。
	assert.equal(packedManifest.id, releaseConfig.id);
	assert.deepEqual(Object.keys(packedManifest), Object.keys(source), "The key order must be preserved.");
	for (const key of Object.keys(source)) {
		if (key === "id") continue;
		assert.equal(packedManifest[key], source[key], `The manifest field ${key} must be unchanged.`);
	}
	assert.equal(packedText, `${JSON.stringify(packedManifest, null, 2)}\n`, "The packaged manifest text must be the rewritten object.");

	// 打包不得改动源 manifest 与 core-plugins.json。
	const after = {
		manifest: createHash("sha256").update(fs.readFileSync(sourceManifestPath)).digest("hex"),
		core: createHash("sha256").update(fs.readFileSync(corePluginsPath)).digest("hex"),
	};
	assert.equal(after.manifest, before.manifest, "The source manifest must not change.");
	assert.equal(after.core, before.core, "core-plugins.json must not change.");
	const registered = JSON.parse(fs.readFileSync(corePluginsPath, "utf8")) as string[];
	assert.ok(!registered.includes(releaseConfig.id), "core-plugins.json must not register the community id.");
});

reported(test, "UT-S02-04", "字节级可复现", async t => {
	const parent = makeTempDirectory(t, "lh-notes-repro-");
	const outputs = ["first", "second", "third"].map(name => path.join(parent, name));
	// 第 3 次之前改写全部产物的 mtime：产物字节不得随文件时间变化。
	for (const name of fs.readdirSync(sharedNotesDist)) {
		const target = path.join(sharedNotesDist, name);
		if (!fs.statSync(target).isFile()) continue;
		fs.utimesSync(target, new Date(1_000_000_000), new Date(1_000_000_000));
	}
	const runs = [
		runPackager(["--dist", sharedNotesDist, "--out", outputs[0]!], repositoryRoot),
		runPackager(["--dist", sharedNotesDist, "--out", outputs[1]!], os.tmpdir()),
		runPackager(["--dist", sharedNotesDist, "--out", outputs[2]!], repositoryRoot),
	];
	for (const run of runs) assert.equal(run.status, 0, `The packager must succeed: ${run.stderr}`);

	const version = (JSON.parse(fs.readFileSync(path.join(sharedNotesDist, "manifest.json"), "utf8")) as { version: string }).version;
	const asset = `notes-community-${version}.zip`;
	const zips = outputs.map(output => fs.readFileSync(path.join(output, asset)));
	// 三个 ZIP 逐字节相同。
	for (let index = 1; index < zips.length; index++) {
		assert.ok(zips[index]!.equals(zips[0]!), "Every run must produce byte-identical archives.");
	}
	const digests = zips.map(bytes => createHash("sha256").update(bytes).digest("hex"));
	assert.equal(new Set(digests).size, 1, "Every run must produce the same archive checksum.");

	// 三份发布清单除 generatedAt 与 publishedAt 外逐字段相等。
	const manifests = outputs.map(output => JSON.parse(fs.readFileSync(path.join(output, "release-manifest.json"), "utf8")) as Record<string, any>);
	const strip = (entry: Record<string, any>) => {
		const copy = JSON.parse(JSON.stringify(entry)) as Record<string, any>;
		delete copy.generatedAt;
		delete copy.listing.releases[0].publishedAt;
		return copy;
	};
	assert.deepEqual(strip(manifests[1]!), strip(manifests[0]!));
	assert.deepEqual(strip(manifests[2]!), strip(manifests[0]!));
	// 两个时间字段都是秒级 UTC。
	const seconds = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
	for (const entry of manifests) {
		assert.match(entry.generatedAt as string, seconds);
		assert.match(entry.listing.releases[0].publishedAt as string, seconds);
	}
});

reported(test, "UT-S02-05", "listing 片段合法且不与保留 ID 冲突", async () => {
	const packaged = packageRelease();
	const listing = packaged.listing;

	// 正例：宿主 feed 解析器接受这个 listing，并原样返回。
	const feed = parseCommunityFeed({ schemaVersion: 1, plugins: [listing] }, corePluginIds);
	assert.equal(feed.plugins.length, 1);
	const parsed = feed.plugins[0]!;
	assert.equal(parsed.id, releaseConfig.id);
	assert.equal(parsed.repository, releaseConfig.repository);
	assert.equal(parsed.author, releaseConfig.author);
	assert.equal(parsed.name, packaged.manifest.name);
	assert.equal(parsed.description, packaged.manifest.description);
	assert.equal(parsed.releases[0]!.version, packaged.manifest.version);
	assert.equal(parsed.releases[0]!.apiVersion, packaged.manifest.apiVersion);
	assert.equal(parsed.releases[0]!.minAppVersion, packaged.manifest.minAppVersion);
	assert.equal(parsed.releases[0]!.tag, `${releaseConfig.tagPrefix}${packaged.manifest.version}`);
	assert.equal(parsed.releases[0]!.asset, `notes-community-${packaged.manifest.version}.zip`);
	assert.deepEqual(parsed.releases[0]!.sha256, createHash("sha256").update(packaged.zip).digest("hex"));

	// 对照：核心登记的 ID 不能作为社区 ID 发布。notes 已不在登记之列，所以取一个真实的核心 ID。
	const reservedId = corePluginIds[0]!;
	assert.notEqual(reservedId, listing.id);
	assert.throws(
		() => parseCommunityFeed({ schemaVersion: 1, plugins: [{ ...listing, id: reservedId }] }, corePluginIds),
		/Invalid community catalog listing/,
	);
});

reported(test, "UT-S02-06", "包内 manifest 经宿主校验器裁决", async () => {
	const packaged = packageRelease();
	const text = `${JSON.stringify(packaged.manifest, null, 2)}\n`;
	const bytes = Buffer.byteLength(text, "utf8");
	assert.ok(bytes <= 32 * 1024, "The packaged manifest must stay under 32 KiB.");

	const manifest = parsePluginManifest(JSON.parse(text), releaseConfig.id, appVersion);
	assert.equal(manifest.id, releaseConfig.id);
	assert.equal(manifest.name, packaged.manifest.name);
	assert.equal(manifest.version, packaged.manifest.version);
	assert.equal(manifest.main, packaged.manifest.main);
	assert.equal(manifest.backend, packaged.manifest.backend);
	assert.equal(manifest.styles, packaged.manifest.styles);

	// 对照：低于 minAppVersion 的宿主版本必须被宿主拒绝。
	assert.throws(
		() => parsePluginManifest(JSON.parse(text), releaseConfig.id, "0.0.1"),
		/Requires LearnHarness/,
	);
});

reported(test, "UT-S02-07", "不安全输入被拒", async t => {
	const parent = makeTempDirectory(t, "lh-notes-unsafe-");
	const cases: { name: string; build: (dist: string) => void; reason: RegExp }[] = [
		{
			name: "符号链接文件",
			build(dist) { fs.symlinkSync(path.join(dist, "main.js"), path.join(dist, "link.js")); },
			reason: /Symbolic links/,
		},
		{
			name: "assets/ 以外的子目录",
			build(dist) { fs.mkdirSync(path.join(dist, "extra")); fs.writeFileSync(path.join(dist, "extra", "note.txt"), "x"); },
			reason: /Unexpected subdirectory/,
		},
		{
			name: "路径含 data 段",
			build(dist) { fs.mkdirSync(path.join(dist, "assets", "data"), { recursive: true }); fs.writeFileSync(path.join(dist, "assets", "data", "secret.txt"), "x"); },
			reason: /must not be "data"/,
		},
		{
			name: ".env 密钥文件",
			build(dist) { fs.writeFileSync(path.join(dist, ".env"), "TOKEN=secret"); },
			reason: /Forbidden secret file/,
		},
		{
			name: ".ts 源文件",
			build(dist) { fs.writeFileSync(path.join(dist, "notes.ts"), "export {};"); },
			reason: /Forbidden source file/,
		},
		{
			name: "package.json",
			build(dist) { fs.writeFileSync(path.join(dist, "package.json"), "{}"); },
			reason: /Forbidden manifest file/,
		},
		{
			name: "node_modules/ 目录",
			build(dist) { fs.mkdirSync(path.join(dist, "node_modules")); fs.writeFileSync(path.join(dist, "node_modules", "index.js"), "x"); },
			reason: /Unexpected subdirectory/,
		},
		{
			name: "空目录",
			build(dist) { for (const name of fs.readdirSync(dist)) fs.rmSync(path.join(dist, name), { recursive: true, force: true }); },
			reason: /is empty/,
		},
		{
			name: "缺失 manifest.json",
			build(dist) { fs.rmSync(path.join(dist, "manifest.json")); },
			reason: /no manifest\.json/,
		},
		{
			name: "manifest.json 非 JSON 对象",
			build(dist) { fs.writeFileSync(path.join(dist, "manifest.json"), "[]"); },
			reason: /must be a JSON object/,
		},
	];

	for (const [index, item] of cases.entries()) {
		// 目录名带序号：中文名折算后可能重复（「符号链接文件」「assets/ 以外的子目录」「空目录」都折算成 "-"）。
		const dist = copyDist(path.join(parent, `${index}-${item.name.replace(/[^a-z]+/gi, "-")}`));
		item.build(dist);
		assert.throws(() => packageCommunity({ dist, config: releaseConfig }), item.reason, `The packager must reject: ${item.name}`);
	}

	// 「路径含 data 段」一例改以命令行运行：非零退出、stderr 含原因、输出目录不留半成品。
	const dataDist = copyDist(path.join(parent, "data-segment-cli"));
	cases[2]!.build(dataDist);
	const output = path.join(parent, "data-segment-out");
	const run = runPackager(["--dist", dataDist, "--out", output]);
	assert.notEqual(run.status, 0, "The packager must fail with a non-zero exit code.");
	assert.match(run.stderr, /must not be "data"/, "The standard error must explain the violation.");
	assert.ok(!fs.existsSync(output) || fs.readdirSync(output).length === 0, "The failed run must not leave any file behind.");

	// 命令行再追加一例：--dist 指向不存在的目录 → 非零退出、stderr 含先构建提示。
	const missingOutput = path.join(parent, "missing-dist-out");
	const missingRun = runPackager(["--dist", path.join(parent, "missing-dist"), "--out", missingOutput]);
	assert.notEqual(missingRun.status, 0, "The packager must fail when the build output directory is missing.");
	assert.match(missingRun.stderr, /Run "npm run build" first\./, "The standard error must tell the user to build the plugin first.");
	assert.ok(!fs.existsSync(missingOutput) || fs.readdirSync(missingOutput).length === 0, "The failed run must not leave any file behind.");
});

reported(test, "UT-S02-08", "尺寸限额", async t => {
	const parent = makeTempDirectory(t, "lh-notes-limits-");

	// ① 单文件超过 16 MiB。
	const oversized = copyDist(path.join(parent, "oversized"));
	fs.writeFileSync(path.join(oversized, "big.bin"), Buffer.alloc(16 * 1024 * 1024 + 1));
	assert.throws(() => packageCommunity({ dist: oversized, config: releaseConfig }), /exceeds the 16 MiB limit/, "A single oversized file must be rejected.");

	// ② assets/ 下两个各 9 MiB：累计未超 48 MiB，但归档超过 16 MiB。
	const archive = copyDist(path.join(parent, "archive"));
	fs.mkdirSync(path.join(archive, "assets"), { recursive: true });
	fs.writeFileSync(path.join(archive, "assets", "one.bin"), Buffer.alloc(9 * 1024 * 1024));
	fs.writeFileSync(path.join(archive, "assets", "two.bin"), Buffer.alloc(9 * 1024 * 1024));
	assert.throws(() => packageCommunity({ dist: archive, config: releaseConfig }), /archive exceeds the 16 MiB limit/, "An oversized archive must be rejected.");

	// 宿主读取器对超长缓冲的拒绝口径与打包器一致。
	assert.throws(() => readCommunityPluginZip(Buffer.alloc(16 * 1024 * 1024 + 1), releaseConfig.id), /Invalid plugin ZIP: archive size/);

	// 真实产物远低于限额。
	const packaged = packageRelease();
	assert.ok(packaged.zip.length < 1024 * 1024, "The real release archive must stay far below the limits.");
});

reported(test, "ST-S02-03", "与核心 notes 并存", async t => {
	const fixture = communityFixture(t, { withCore: true });
	const { host } = fixture;
	await host.setCommunityEnabled(true);

	// 社区版经真实安装链装入并启用。
	const installed = await fixture.install();
	assert.equal(installed.status, 200, `The community install must succeed: ${JSON.stringify(installed.body)}`);
	await host.setEnabled("notes-community", true);
	await host.setEnabled("notes", true);

	for (const agent of ["teacher", "practice"] as const) {
		const contributions = host.agentContributions({ chatId: `chat-${agent}`, agent }, []);
		assert.deepEqual(contributions.tools.map(tool => tool.name), ["save_note"], `${agent} must receive exactly one save_note tool.`);
		assert.equal(contributions.instructions.length, 1, `${agent} must receive exactly one instruction.`);
		const community = host.list().find(plugin => plugin.id === "notes-community");
		assert.equal(community?.status, "active", "The community plugin must stay active despite the tool collision.");
		assert.equal(community?.error, `Agent contributions (${agent}): Plugin tool name collision: save_note`);
	}

	// 工具归属核心版：笔记落在核心版的账本里，社区版列表为空。
	const teacher = host.agentContributions({ chatId: "chat-teacher", agent: "teacher" }, []);
	const saved = await teacher.tools[0]!.execute("call-1", { title: "Core note", body: "Core note body" }, undefined) as { isError?: boolean };
	assert.notEqual(saved.isError, true);
	const coreNotes = await host.call("notes", "notes.list", {}) as { notes: { title: string }[] };
	const communityNotes = await host.call("notes-community", "notes.list", {}) as { notes: { title: string }[] };
	assert.equal(coreNotes.notes.length, 1, "The captured note must land in the core plugin.");
	assert.equal(communityNotes.notes.length, 0, "The community plugin must not receive the core plugin's note.");

	// 两个插件的数据目录不同；社区版自己写入的笔记只出现在社区版列表。
	const coreData = fixture.dataDirectories.get("notes");
	const communityData = fixture.dataDirectories.get("notes-community");
	assert.ok(coreData && communityData, "Both plugins must receive a data directory.");
	assert.notEqual(coreData, communityData, "The two plugins must use different data directories.");
	await host.call("notes-community", "notes.create", { title: "Community note", body: "Community note body", source: { kind: "manual" } });
	const afterCreate = await host.call("notes-community", "notes.list", {}) as { notes: { title: string }[] };
	assert.equal(afterCreate.notes.length, 1, "The community plugin must keep its own note.");
	assert.equal(afterCreate.notes[0]!.title, "Community note");

	// 停用社区版：核心版仍贡献工具，数据不变。
	await host.setEnabled("notes-community", false);
	const afterDisable = host.agentContributions({ chatId: "chat-teacher", agent: "teacher" }, []);
	assert.deepEqual(afterDisable.tools.map(tool => tool.name), ["save_note"], "The core plugin must keep contributing save_note.");
	const coreAfterDisable = await host.call("notes", "notes.list", {}) as { notes: { title: string }[] };
	assert.equal(coreAfterDisable.notes.length, 1, "The core data must be unchanged.");

	// 重新启用社区版：下一轮警告重现。
	await host.setEnabled("notes-community", true);
	host.agentContributions({ chatId: "chat-teacher", agent: "teacher" }, []);
	assert.equal(
		host.list().find(plugin => plugin.id === "notes-community")?.error,
		"Agent contributions (teacher): Plugin tool name collision: save_note",
	);

	// 停用核心版：工具归属社区版，社区版的警告被清除。
	await host.setEnabled("notes", false);
	const afterCoreDisabled = host.agentContributions({ chatId: "chat-teacher", agent: "teacher" }, []);
	assert.deepEqual(afterCoreDisabled.tools.map(tool => tool.name), ["save_note"], "The community plugin must now own save_note.");
	assert.equal(host.list().find(plugin => plugin.id === "notes-community")?.error, undefined, "The recovered loadout must clear the warning.");

	// 末步直接证据：核心版停用期间执行 save_note，新笔记只能落在社区版的账本里。
	const communitySaved = await afterCoreDisabled.tools[0]!.execute("call-2", { title: "Community note via tool", body: "Community note via tool body" }, undefined) as { isError?: boolean };
	assert.notEqual(communitySaved.isError, true, "The community plugin must own the save_note tool.");
	const communityFinal = await host.call("notes-community", "notes.list", {}) as { notes: { title: string }[] };
	assert.equal(communityFinal.notes.length, 2, "The community plugin must receive the new note.");
	assert.ok(
		communityFinal.notes.some(note => note.title === "Community note via tool"),
		"The new note must appear in the community plugin's list.",
	);

	// 核心版的列表不变：重新启用核心版后查看，仍是原来那一条。
	await host.setEnabled("notes", true);
	const coreFinal = await host.call("notes", "notes.list", {}) as { notes: { title: string }[] };
	assert.equal(coreFinal.notes.length, 1, "The core plugin's note list must stay unchanged.");
	assert.equal(coreFinal.notes[0]!.title, "Core note", "The core plugin must keep its own note.");
});

reported(test, "ST-S02-04", "不合规包被宿主拒绝且不留文件", async t => {
	const fixture = communityFixture(t);
	const { host } = fixture;
	await host.setCommunityEnabled(true);

	// 不留文件检查：三个情形各自结束后，插件目录与宿主列表里都不得出现该插件。
	const assertNoLeftovers = () => {
		assert.ok(!fs.existsSync(path.join(fixture.directory, "notes-community")), "No plugin directory may be left behind.");
		assert.ok(!host.list().some(plugin => plugin.id === "notes-community"), "The rejected plugin must not appear in the host.");
	};
	assertNoLeftovers();

	// A：Release 资产换为未经 id 改写的包（包内 id 仍是 notes）。
	const compliant = packageRelease();
	const rawManifest = fs.readFileSync(path.join(sharedNotesDist, "manifest.json"), "utf8");
	const rawPackage = minimalZip([
		["manifest.json", rawManifest],
		["main.js", fs.readFileSync(path.join(sharedNotesDist, "main.js"), "utf8")],
		["backend.cjs", fs.readFileSync(path.join(sharedNotesDist, "backend.cjs"), "utf8")],
	]);
	fixture.setAsset(rawPackage);
	fixture.setListing({ ...compliant.listing, releases: [{ ...compliant.listing.releases[0]!, sha256: createHash("sha256").update(rawPackage).digest("hex") }] } as ReleaseListing);
	const rejected = await fixture.install();
	assert.equal(rejected.status, 409, "A package with the wrong plugin id must be rejected.");
	assert.match(rejected.body.error ?? "", /Cannot install this package/);
	assert.match(rejected.body.error ?? "", /No plugin files changed/);
	assertNoLeftovers();

	// B：合规资产，但 listing 的校验和被改。
	fixture.setAsset(compliant.zip);
	fixture.setListing({ ...compliant.listing, releases: [{ ...compliant.listing.releases[0]!, sha256: "a".repeat(64) }] } as ReleaseListing);
	const mismatch = await fixture.install();
	assert.equal(mismatch.status, 409, "A checksum mismatch must be rejected.");
	assert.match(mismatch.body.error ?? "", /does not match the catalog checksum/);
	assertNoLeftovers();

	// C：listing 的 ID 改为核心保留 ID（notes 已不在登记之列，取一个真实的核心 ID）：整个 feed 不可解析。
	fixture.setListing({ ...compliant.listing, id: corePluginIds[0]! } as ReleaseListing);
	const browse = await fixture.browse();
	assert.equal(browse.status, 503, "A listing with a reserved id must make the catalog unavailable.");
	assert.match(JSON.stringify(browse.body), /The community plugin catalog is unavailable/);
	assertNoLeftovers();
});

reported(test, "UT-S02-10", "自检拒绝路径", async t => {
	const material = releaseMaterial(t);

	// 对照：原件必须通过全部 10 项检查。
	const control = checkCommunityRelease({ manifestPath: material.manifestPath, appVersion, coreIds: corePluginIds });
	assert.equal(control.checks.length, 10, "The self check must run all ten checks.");
	assert.equal(control.ok, true, `The control release must pass every check: ${JSON.stringify(control.failures)}`);
	assert.deepEqual(control.failures, []);

	// 变体 A~K：逐个变体都必须被拦下，且 failures 含该变体的首发检查项。
	const variants: { key: string; expected: string; mutate: (variant: ReleaseMaterial) => void }[] = [
		{
			key: "A", expected: "ZIP 文件",
			mutate(variant) {
				const bytes = fs.readFileSync(variant.zipPath);
				fs.writeFileSync(variant.zipPath, bytes.subarray(0, bytes.length - 1));
			},
		},
		{
			key: "B", expected: "校验和",
			mutate(variant) {
				const manifest = readReleaseManifest(variant.manifestPath);
				manifest.sha256 = "b".repeat(64);
				writeReleaseManifest(variant.manifestPath, manifest);
			},
		},
		{
			key: "C", expected: "ZIP 文件",
			mutate(variant) {
				const manifest = readReleaseManifest(variant.manifestPath);
				manifest.bytes = Number(manifest.bytes) + 1;
				writeReleaseManifest(variant.manifestPath, manifest);
			},
		},
		{
			key: "D", expected: "manifest 与 release 一致",
			mutate(variant) {
				const manifest = readReleaseManifest(variant.manifestPath);
				manifest.listing.releases[0].version = "0.2.0";
				writeReleaseManifest(variant.manifestPath, manifest);
			},
		},
		{
			key: "E", expected: "listing 合法性",
			mutate(variant) {
				const manifest = readReleaseManifest(variant.manifestPath);
				manifest.listing.releases[0].tag = "release-0.1.0";
				writeReleaseManifest(variant.manifestPath, manifest);
			},
		},
		{
			key: "F", expected: "listing 合法性",
			mutate(variant) {
				// 与保留 ID 冲突：notes 已不在登记之列，取一个真实的核心 ID。
				const manifest = readReleaseManifest(variant.manifestPath);
				manifest.id = corePluginIds[0]!;
				manifest.listing.id = corePluginIds[0]!;
				writeReleaseManifest(variant.manifestPath, manifest);
			},
		},
		{
			key: "G", expected: "listing 合法性",
			mutate(variant) {
				const manifest = readReleaseManifest(variant.manifestPath);
				manifest.listing.releases[0].publishedAt = "2026-12-09T08:30:00.000Z";
				writeReleaseManifest(variant.manifestPath, manifest);
			},
		},
		{
			key: "H", expected: "入口文件",
			mutate(variant) {
				// 以 main.js 置空的 dist 重新打包：入口文件存在但为空。
				fs.writeFileSync(path.join(variant.dist, "main.js"), "");
				const run = runPackager(["--dist", variant.dist, "--out", path.join(variant.root, "out")]);
				assert.equal(run.status, 0, `The packager must succeed: ${run.stderr}`);
			},
		},
		{
			key: "I", expected: "ZIP 结构",
			mutate(variant) {
				const manifest = readReleaseManifest(variant.manifestPath);
				manifest.files = manifest.files.filter((file: { name: string }) => file.name !== "styles.css");
				writeReleaseManifest(variant.manifestPath, manifest);
			},
		},
		{
			key: "J", expected: "仅 id 被改写",
			mutate(variant) {
				const source = JSON.parse(fs.readFileSync(variant.sourceManifestPath, "utf8")) as Record<string, unknown>;
				source.version = "0.9.9";
				fs.writeFileSync(variant.sourceManifestPath, `${JSON.stringify(source, null, 2)}\n`, "utf8");
			},
		},
		{
			key: "K", expected: "ZIP 文件",
			mutate(variant) {
				// 追加填充至 16 MiB + 1 字节，并同步清单里的 bytes。
				const bytes = fs.readFileSync(variant.zipPath);
				const padded = Buffer.concat([bytes, Buffer.alloc(16 * 1024 * 1024 + 1 - bytes.length)]);
				fs.writeFileSync(variant.zipPath, padded);
				const manifest = readReleaseManifest(variant.manifestPath);
				manifest.bytes = padded.length;
				writeReleaseManifest(variant.manifestPath, manifest);
			},
		},
	];

	for (const variant of variants) {
		const copy = copyMaterial(material, variant.key);
		variant.mutate(copy);

		// 函数入口：ok 为 false，且 failures 含该变体的首发检查项。
		const result = checkCommunityRelease({ manifestPath: copy.manifestPath, appVersion, coreIds: corePluginIds });
		assert.equal(result.ok, false, `The variant must be rejected: ${variant.key}`);
		assert.ok(
			result.failures.includes(variant.expected),
			`The variant must fail the "${variant.expected}" check: ${variant.key} → ${JSON.stringify(result.failures)}`,
		);

		// 命令行入口：退出码 1（不是用法错误的 2），标准输出点出失败的检查项。
		const run = runSelfCheck([copy.manifestPath]);
		assert.equal(run.status, 1, `The self check must exit 1: ${variant.key} → ${run.stdout}${run.stderr}`);
		assert.ok(run.stdout.includes(variant.expected), `The output must name the failing check: ${variant.key}`);
	}
});

reported(test, "ST-S02-01", "发布流水线端到端：打包 → 自检", async t => {
	const root = makeTempDirectory(t, "lh-notes-pipeline-");
	const out = path.join(root, "out");

	// 子进程打包：工作目录为仓库根，--dist 指向新鲜构建产物。
	const pack = runPackager(["--dist", sharedNotesDist, "--out", out], repositoryRoot);
	assert.equal(pack.status, 0, `The packager must succeed: ${pack.stderr}`);

	const version = (JSON.parse(fs.readFileSync(path.join(pluginRoot, "manifest.json"), "utf8")) as { version: string }).version;
	const asset = `notes-community-${version}.zip`;
	// 输出目录恰有 ZIP 与发布清单两个文件。
	assert.deepEqual(
		fs.readdirSync(out).sort(),
		["release-manifest.json", asset].sort(),
		"The output directory must hold exactly the archive and the release manifest.",
	);

	// 清单含发布清单格式的全部字段（契约见插件仓库的规格副本 feature-community-release.md §4.6）。
	const manifest = readReleaseManifest(path.join(out, "release-manifest.json"));
	for (const key of ["schemaVersion", "id", "version", "generatedAt", "zip", "bytes", "sha256", "sourceManifest", "files", "listing"]) {
		assert.ok(key in manifest, `The release manifest must contain ${key}.`);
	}
	// listing 可被宿主 feed 解析器接受。
	const feed = parseCommunityFeed({ schemaVersion: 1, plugins: [manifest.listing] }, corePluginIds);
	assert.equal(feed.plugins.length, 1);
	assert.equal(feed.plugins[0]!.id, releaseConfig.id);

	// 清单的 sha256 与 bytes 与独立计算一致。
	const bytes = fs.readFileSync(path.join(out, asset));
	assert.equal(manifest.sha256, createHash("sha256").update(bytes).digest("hex"), "The manifest checksum must match the archive.");
	assert.equal(manifest.bytes, bytes.length, "The manifest size must match the archive.");

	// 自检子进程：退出码 0，标准输出含 10 项 PASS 与摘要。
	const check = runSelfCheck([path.join(out, "release-manifest.json")]);
	assert.equal(check.status, 0, `The self check must pass: ${check.stdout}${check.stderr}`);
	assert.equal((check.stdout.match(/PASS/g) ?? []).length, 10, "The self check must report ten PASS lines.");
	assert.ok(check.stdout.includes(asset), "The summary must name the asset.");
	assert.ok(check.stdout.includes(`tag: ${manifest.listing.releases[0].tag}`), "The summary must name the tag.");
	assert.ok(check.stdout.includes(manifest.sha256), "The summary must carry the checksum.");
	assert.ok(check.stdout.includes(JSON.stringify(manifest.listing, null, 2)), "The summary must carry the listing JSON.");
});

reported(test, "ST-S02-05", "干净检出从零构建并发布", async t => {
	const root = makeTempDirectory(t, "lh-notes-clean-");
	const copy = path.join(root, "notes");

	// 干净副本：只复制插件仓库下的 src/、scripts/、manifest.json、community-release.json（不含 dist/build/node_modules/.sdk/data）。
	fs.mkdirSync(copy, { recursive: true });
	fs.cpSync(path.join(pluginRoot, "src"), path.join(copy, "src"), { recursive: true });
	fs.cpSync(path.join(pluginRoot, "scripts"), path.join(copy, "scripts"), { recursive: true });
	fs.copyFileSync(path.join(pluginRoot, "manifest.json"), path.join(copy, "manifest.json"));
	fs.copyFileSync(path.join(pluginRoot, "community-release.json"), path.join(copy, "community-release.json"));

	// 副本内从零构建。
	const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test" };
	delete childEnv.NODE_TEST_CONTEXT;
	const build = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: copy, env: childEnv, encoding: "utf8" });
	assert.equal(build.status, 0, `The clean copy must build: ${build.stderr}`);

	// 用插件仓库的打包器对副本 dist 打包。
	const out = path.join(copy, "out");
	const pack = runPackager(["--dist", path.join(copy, "dist"), "--out", out]);
	assert.equal(pack.status, 0, `The packager must succeed: ${pack.stderr}`);

	// 用本仓库根的自检检查副本清单。
	const check = runSelfCheck([path.join(out, "release-manifest.json")]);
	assert.equal(check.status, 0, `The self check must pass: ${check.stdout}${check.stderr}`);

	// 与同一测试内对新鲜构建 dist 打包得到的 ZIP 比较：同输入必须字节级一致。
	const version = (JSON.parse(fs.readFileSync(path.join(pluginRoot, "manifest.json"), "utf8")) as { version: string }).version;
	const copyZip = fs.readFileSync(path.join(out, `notes-community-${version}.zip`));
	const workspaceZip = packageRelease().zip;
	assert.ok(copyZip.equals(workspaceZip), "The clean copy must produce a byte-identical archive.");
});

reported(test, "UT-S02-09", "发布 README 满足应用内渲染约束", async t => {
	const readmePath = path.join(pluginRoot, "README.md");
	const bytes = fs.readFileSync(readmePath);
	const markdown = bytes.toString("utf8");
	const repository = releaseConfig.repository;
	// pinned README 源：40 位提交 sha 与 README.md 路径。
	const source = { commit: "a".repeat(40), path: "README.md" };

	// 体积：UTF-8 字节数不超过应用内渲染上限。
	assert.ok(bytes.length <= COMMUNITY_README_MARKDOWN_LIMIT, `The README must stay within the render limit: ${bytes.length}`);

	// 宿主解析器接受这份 README 快照。
	const snapshot = parseCommunityReadme({ repository, commit: source.commit, path: source.path, markdown });
	assert.equal(snapshot.repository, repository);
	assert.equal(snapshot.markdown, markdown);

	// 零图片：既无 Markdown 图片语法，也无静态 img 标签。
	assert.ok(!markdown.includes("!["), "The README must not contain Markdown images.");
	assert.ok(!markdown.includes("<img"), "The README must not contain HTML images.");
	assert.deepEqual(communityReadmeReferences(repository, source, markdown), [], "The README must not reference any image.");

	// 仓库地址、许可与宿主基线版本。
	assert.ok(markdown.includes(`https://github.com/${repository}`), "The README must point at the published repository.");
	assert.ok(markdown.includes("AGPL-3.0-only"), "The README must state the license.");
	const sourceManifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, "manifest.json"), "utf8")) as { minAppVersion: string };
	assert.ok(markdown.includes(sourceManifest.minAppVersion), "The README must state the minimum host version.");

	// 必含段落：环境要求、安装步骤、使用说明、数据与隐私、源码与许可。
	for (const heading of ["## Requirements", "## Installation", "## Usage", "## Data and privacy", "## Source and license"]) {
		assert.ok(markdown.includes(heading), `The README must contain the "${heading}" section.`);
	}
	for (const step of ["Browse", "Install", "Enable"]) {
		assert.ok(markdown.includes(step), `The installation steps must mention ${step}.`);
	}

	// 英文 README：不含 CJK 字符。
	assert.ok(!/[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(markdown), "The README must be written in English.");
});

reported(test, "UT-S02-11", "发布材料与命令齐备且相互一致", async t => {
	// 发布命令已随插件迁出：本仓库的根 package.json 不再有一键发布脚本，构建与打包在插件仓库里。
	const rootPackage = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };
	assert.ok(!("plugins:release-community" in rootPackage.scripts), "The host repository must not keep a notes release command.");

	// 插件仓库的脚本：release 以 && 串联构建与打包两段；test 限制并发。
	const pluginScripts = (JSON.parse(fs.readFileSync(path.join(pluginRoot, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
	assert.deepEqual(
		pluginScripts.release?.split(" && "),
		["node scripts/build.mjs", "node scripts/package-community.mjs"],
		"The plugin release command must chain the build and the packaging.",
	);
	assert.match(pluginScripts.test ?? "", /--test-concurrency=\d+/, "The plugin test command must limit the test concurrency.");

	// 发布配置：ID 不与核心登记冲突，仓库地址与 tag 前缀合法。
	assert.equal(releaseConfig.id, "notes-community");
	assert.ok(!corePluginIds.includes(releaseConfig.id), "The community id must not collide with a core plugin id.");
	assert.match(releaseConfig.repository, REPOSITORY_PATTERN);
	assert.ok(releaseConfig.tagPrefix === "" || releaseConfig.tagPrefix === "v", "The tag prefix must be empty or \"v\".");

	// 两份发布材料存在且非空。README 只提发布仓库；发布清单文档至少指向发布仓库——
	// 社区目录的收录申请要开在上游仓库，所以它里面还会出现上游仓库的地址。
	const readme = fs.readFileSync(path.join(pluginRoot, "README.md"), "utf8");
	const release = fs.readFileSync(path.join(pluginRoot, "RELEASE.md"), "utf8");
	assert.ok(readme.trim().length > 0, "The release README must not be empty.");
	assert.ok(release.trim().length > 0, "The release document must not be empty.");
	const addressPattern = /https:\/\/github\.com\/[A-Za-z0-9._-]*[A-Za-z0-9_-](?:\/[A-Za-z0-9._-]*[A-Za-z0-9_-])*/g;
	const expectedAddress = `https://github.com/${releaseConfig.repository}`;
	const readmeAddresses: string[] = readme.match(addressPattern) ?? [];
	assert.ok(readmeAddresses.length > 0, "README.md must point at the published repository.");
	for (const address of readmeAddresses) assert.equal(address, expectedAddress, `README.md must only mention the published repository: ${address}`);
	const releaseAddresses: string[] = release.match(addressPattern) ?? [];
	assert.ok(releaseAddresses.includes(expectedAddress), "RELEASE.md must point at the published repository.");

	// 发布清单文档的十个章节。
	for (const heading of ["发布前检查", "跑测试", "生成发布材料", "合规自检", "提交并推送", "上传 Release", "提交 listing", "发布后验证", "回滚", "自检失败对照"]) {
		assert.ok(release.includes(heading), `The release document must contain the "${heading}" section.`);
	}
	assert.ok(!release.includes("git@"), "The release document must not contain SSH addresses.");

	// 插件版本号：源 manifest、插件 package.json 与 package-lock.json 三处一致。
	const sourceManifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, "manifest.json"), "utf8")) as { version: string };
	const pluginPackage = JSON.parse(fs.readFileSync(path.join(pluginRoot, "package.json"), "utf8")) as { version: string };
	const pluginLock = (JSON.parse(fs.readFileSync(path.join(pluginRoot, "package-lock.json"), "utf8")) as { packages: { "": { version: string } } }).packages[""].version;
	assert.equal(pluginPackage.version, sourceManifest.version, "The plugin package and the source manifest must share one version.");
	assert.equal(pluginLock, sourceManifest.version, "The plugin lockfile and the source manifest must share one version.");
});

reported(test, "ST-S02-02", "社区版经 Browse 安装并启用", async t => {
	// 发布流水线的真实产物：发布清单与归档字节。
	const root = makeTempDirectory(t, "lh-notes-browse-");
	const out = path.join(root, "out");
	const pack = runPackager(["--dist", sharedNotesDist, "--out", out]);
	assert.equal(pack.status, 0, `The packager must succeed: ${pack.stderr}`);
	const manifest = readReleaseManifest(path.join(out, "release-manifest.json"));
	const listing = manifest.listing as ReleaseListing;
	const archive = fs.readFileSync(path.join(out, String(manifest.zip)));
	assert.equal(manifest.sha256, createHash("sha256").update(archive).digest("hex"), "The manifest checksum must match the archive.");

	// 公开仓库里的 pinned README：插件仓库根 README.md 的原文，固定到 40 位提交 sha。
	const readmeMarkdown = fs.readFileSync(path.join(pluginRoot, "README.md"), "utf8");
	const readmeSource = { commit: "a".repeat(40), path: "README.md" };

	const fixture = communityFixture(t);
	fixture.setListing({ ...listing, releases: [{ ...listing.releases[0]!, readme: readmeSource }] });
	fixture.setAsset(archive);
	fixture.setReadmeMarkdown(readmeMarkdown);
	const { host } = fixture;
	await host.setCommunityEnabled(true);

	// Browse：列表里出现该插件，安装动作为 Install，展示的校验和与清单一致。
	const browse = await fixture.browse();
	assert.equal(browse.status, 200, `Browse must succeed: ${JSON.stringify(browse.body)}`);
	const offer = browse.body.offers.find(item => item.listing.id === releaseConfig.id);
	assert.ok(offer, "Browse must offer the community plugin.");
	assert.equal(offer.action, "Install");
	assert.equal(offer.release?.sha256, manifest.sha256, "Browse must show the published checksum.");

	// pinned README：原文与零图片。
	const readme = await fixture.readme();
	assert.equal(readme.status, 200, `The README request must succeed: ${JSON.stringify(readme.body)}`);
	assert.equal(readme.body.markdown, readmeMarkdown, "The README must be served from the pinned repository file.");
	assert.deepEqual(readme.body.images, [], "The README must not reference any image.");

	// 安装：装出的文件与归档成员逐字节一致。
	const installed = await fixture.install();
	assert.equal(installed.status, 200, `The community install must succeed: ${JSON.stringify(installed.body)}`);
	const dist = path.join(fixture.directory, "notes-community", "dist");
	for (const [name, content] of readCommunityPluginZip(archive, releaseConfig.id)) {
		assert.ok(fs.readFileSync(path.join(dist, name)).equals(content), `The installed file must match the archive member: ${name}`);
	}

	// 启用：插件处于 active，无报错；agent 拿到一个 save_note 工具与一条指令。
	await host.setEnabled(releaseConfig.id, true);
	const listed = host.list().find(plugin => plugin.id === releaseConfig.id);
	assert.equal(listed?.status, "active", "The community plugin must be active.");
	assert.equal(listed?.error, undefined, "The community plugin must not report an error.");
	const contributions = host.agentContributions({ chatId: "chat-teacher", agent: "teacher" }, []);
	assert.deepEqual(contributions.tools.map(tool => tool.name), ["save_note"], "The agent must receive exactly one save_note tool.");
	assert.equal(contributions.instructions.length, 1, "The agent must receive exactly one instruction.");

	// 创建笔记：笔记落进插件自己的账本，数据写在插件自己的数据目录里。
	const created = await host.call(releaseConfig.id, "notes.create", { title: "Community note", body: "Community note body", source: { kind: "manual" } }) as { note: { title: string } };
	assert.equal(created.note.title, "Community note");
	const listedNotes = await host.call(releaseConfig.id, "notes.list", {}) as { notes: { title: string }[] };
	assert.ok(listedNotes.notes.some(note => note.title === "Community note"), "The new note must appear in the library.");
	const dataDirectory = fixture.dataDirectories.get(releaseConfig.id);
	assert.equal(dataDirectory, path.join(fixture.directory, "notes-community", "data"), "The plugin must write into its own data directory.");
	assert.ok(fs.existsSync(path.join(String(dataDirectory), "notes.jsonl")), "The note ledger must live in the plugin data directory.");

	// 停用后卸载：构建产物被移除，本地数据保留；刷新后宿主不再列出该插件。
	await host.setEnabled(releaseConfig.id, false);
	const removed = await fixture.uninstall();
	assert.equal(removed.status, 200, `The uninstall must succeed: ${JSON.stringify(removed.body)}`);
	assert.ok(!fs.existsSync(dist), "The uninstall must remove the installed build.");
	assert.ok(fs.existsSync(path.join(fixture.directory, "notes-community", "data")), "The uninstall must keep the local data.");
	await host.refresh();
	assert.ok(!host.list().some(plugin => plugin.id === releaseConfig.id), "The uninstalled plugin must be gone from the host.");

	// fake fetch 的请求 URL 恰为 feed、pinned README 与 Release 资产三处。
	const expectedUrls = new Set([
		COMMUNITY_FEED_URL,
		communityRepositoryFile(releaseConfig.repository, readmeSource.commit, readmeSource.path),
		`https://github.com/${releaseConfig.repository}/releases/download/${listing.releases[0]!.tag}/${listing.releases[0]!.asset}`,
	]);
	assert.deepEqual(new Set(fixture.fetched), expectedUrls, "The catalog must only reach the feed, the pinned README and the release asset.");
});
