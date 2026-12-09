// 合规自检：核对一份社区发布清单（release-manifest.json）与其发布包是否满足宿主的真实校验链。
//
// 设计约束（功能规格 §五「合规自检」）：
// - 判据一律调用宿主既有解析器 readCommunityPluginZip / parsePluginManifest / parseCommunityFeed，
//   本脚本不另抄宿主判据；「manifest 与 release 一致」复刻宿主下载安装链 build() 的比对。
// - 十项检查按规格顺序执行，全部执行后统一报告：任何一项失败都不让后续项消失，
//   无法执行的后续项同样落为 FAIL，并在 detail 里写明原因。
// - 与打包器一样提供可 import 的导出；仅在作为主模块执行时才解析参数并设置退出码。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COMMUNITY_ZIP_LIMIT, parseCommunityFeed } from "../src/core/community-catalog.ts";
import { parsePluginManifest } from "../src/core/plugins.ts";
import { readCommunityPluginZip } from "../src/server/community-plugin-zip.ts";

// 仓库根目录：以脚本所在位置推导，不依赖进程工作目录。
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 包内 manifest 的体积上限（与宿主安装链一致）。
const MANIFEST_LIMIT = 32 * 1024;
// 成员数、单文件与累计体积上限（与宿主 ZIP 读取器一致）。
const MAX_ENTRIES = 768;
const FILE_LIMIT = 16 * 1024 * 1024;
const EXPANDED_LIMIT = 48 * 1024 * 1024;

export type CommunityCheck = { name: string; ok: boolean; detail: string };
export type CommunityCheckResult = { ok: boolean; checks: CommunityCheck[]; failures: string[] };

type ManifestFile = { name: string; bytes: number; sha256: string };

/** 检查失败：detail 写「期望 / 实际」。显式标注 never 类型，调用点据此收窄流分析。 */
const fail: (expected: string, actual: string) => never = (expected, actual) => {
	throw new Error(`期望：${expected}；实际：${actual}`);
};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * 自检一份发布清单。
 *
 * @param {{ manifestPath: string, appVersion: string, coreIds: readonly string[] }} input 清单路径、宿主基线版本与保留 ID 集合
 * @returns {{ ok: boolean, checks: { name: string; ok: boolean; detail: string }[], failures: string[] }} 逐项结果与失败项名称
 */
export function checkCommunityRelease(input: { manifestPath: string; appVersion: string; coreIds: readonly string[] }): CommunityCheckResult {
	const { manifestPath, appVersion, coreIds } = input;
	const manifestDirectory = path.dirname(path.resolve(manifestPath));
	const checks: CommunityCheck[] = [];

	// 各检查项之间传递的中间结果。
	let manifest: Record<string, unknown> | null = null;
	let listing: Record<string, unknown> | null = null;
	let files: ManifestFile[] = [];
	let zipBytes: Buffer | null = null;
	let members: Map<string, Buffer> | null = null;
	let packageManifest: Record<string, unknown> | null = null;

	// 逐项执行：任何一项失败都不影响后续项的执行。
	const run = (name: string, judgement: () => string): void => {
		try { checks.push({ name, ok: true, detail: judgement() }); }
		catch (error) { checks.push({ name, ok: false, detail: message(error) }); }
	};

	// 取 listing 的首个 release；缺失即视为无法执行。
	const releaseOf = (): Record<string, unknown> => {
		const releases = listing?.releases;
		if (!listing || !Array.isArray(releases) || releases.length === 0) throw new Error("无法执行：清单里没有 listing.releases");
		const release = releases[0];
		if (!release || typeof release !== "object" || Array.isArray(release)) throw new Error("无法执行：listing.releases[0] 不是对象");
		return release as Record<string, unknown>;
	};

	// 1 清单结构
	run("清单结构", () => {
		let parsed: unknown;
		try { parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")); }
		catch (error) { throw new Error(`期望：清单是合法 JSON；实际：${message(error)}`); }
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("清单是 JSON 对象", JSON.stringify(parsed) ?? "null");
		const record = parsed as Record<string, unknown>;
		if (record.schemaVersion !== 1) fail("schemaVersion 等于 1", JSON.stringify(record.schemaVersion) ?? "undefined");
		for (const key of ["id", "version", "zip", "sha256", "sourceManifest"]) {
			const value = record[key];
			if (typeof value !== "string" || !value.trim()) fail(`${key} 是非空字符串`, JSON.stringify(value) ?? "undefined");
		}
		if (typeof record.bytes !== "number" || !Number.isSafeInteger(record.bytes)) fail("bytes 是整数", JSON.stringify(record.bytes) ?? "undefined");
		if (!Array.isArray(record.files)) fail("files 是数组", JSON.stringify(record.files) ?? "undefined");
		for (const [index, entry] of (record.files as unknown[]).entries()) {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(`files[${index}] 是对象`, JSON.stringify(entry) ?? "null");
			const item = entry as Record<string, unknown>;
			if (typeof item.name !== "string" || !item.name.trim()) fail(`files[${index}].name 是非空字符串`, JSON.stringify(item.name) ?? "undefined");
			if (typeof item.bytes !== "number" || !Number.isSafeInteger(item.bytes)) fail(`files[${index}].bytes 是整数`, JSON.stringify(item.bytes) ?? "undefined");
			if (typeof item.sha256 !== "string" || !item.sha256.trim()) fail(`files[${index}].sha256 是非空字符串`, JSON.stringify(item.sha256) ?? "undefined");
		}
		if (!record.listing || typeof record.listing !== "object" || Array.isArray(record.listing)) fail("listing 是对象", JSON.stringify(record.listing) ?? "undefined");
		manifest = record;
		listing = record.listing as Record<string, unknown>;
		files = record.files as ManifestFile[];
		return `字段齐备（id=${record.id}，version=${record.version}，files ${files.length} 项）`;
	});

	// 2 ZIP 文件
	run("ZIP 文件", () => {
		const record = manifest;
		if (!record) throw new Error("无法执行：清单结构检查未通过");
		const zipPath = path.resolve(manifestDirectory, record.zip as string);
		if (!fs.existsSync(zipPath)) fail(`清单目录下的 ZIP 文件存在（${record.zip}）`, "文件不存在");
		const bytes = fs.readFileSync(zipPath);
		if (bytes.length !== record.bytes) fail(`ZIP 字节数等于清单的 bytes（${record.bytes}）`, `${bytes.length}`);
		if (bytes.length > COMMUNITY_ZIP_LIMIT) fail(`ZIP 不超过 ${COMMUNITY_ZIP_LIMIT} 字节`, `${bytes.length}`);
		zipBytes = bytes;
		return `${record.zip}（${bytes.length} 字节）`;
	});

	// 3 校验和
	run("校验和", () => {
		const record = manifest;
		const bytes = zipBytes;
		if (!record || !bytes) throw new Error("无法执行：ZIP 文件检查未通过");
		const digest = createHash("sha256").update(bytes).digest("hex");
		if (digest !== record.sha256) fail(`ZIP 的 sha256 等于清单的 sha256（${record.sha256}）`, digest);
		const release = releaseOf();
		if (release.sha256 !== digest) fail(`listing.releases[0].sha256 等于 ${digest}`, String(release.sha256));
		return digest;
	});

	// 4 listing 合法性
	run("listing 合法性", () => {
		const current = listing;
		if (!current) throw new Error("无法执行：清单结构检查未通过");
		parseCommunityFeed({ schemaVersion: 1, plugins: [current] }, coreIds);
		return "宿主 feed 解析器接受该 listing";
	});

	// 5 ZIP 结构
	run("ZIP 结构", () => {
		const record = manifest;
		const bytes = zipBytes;
		if (!record || !bytes) throw new Error("无法执行：ZIP 文件检查未通过");
		const parsed = readCommunityPluginZip(bytes, record.id as string);
		const names = [...parsed.keys()].sort();
		const listed = files.map(item => item.name).sort();
		if (names.length !== listed.length || names.some((name, index) => name !== listed[index])) {
			fail(`成员名集合等于 files 的名称集合（${listed.join(", ")}）`, names.join(", "));
		}
		for (const item of files) {
			const content = parsed.get(item.name);
			if (!content) fail(`成员 ${item.name} 存在于包内`, "不存在");
			if (content.length !== item.bytes) fail(`成员 ${item.name} 的字节数等于 ${item.bytes}`, `${content.length}`);
			const digest = createHash("sha256").update(content).digest("hex");
			if (digest !== item.sha256) fail(`成员 ${item.name} 的 sha256 等于 ${item.sha256}`, digest);
		}
		members = parsed;
		return `${names.length} 个成员与 files 逐项一致`;
	});

	// 6 包内 manifest
	run("包内 manifest", () => {
		const parsedMembers = members;
		const record = manifest;
		if (!parsedMembers || !record) throw new Error("无法执行：ZIP 结构检查未通过");
		const raw = parsedMembers.get("manifest.json");
		if (!raw) fail("包内含 manifest.json", "不存在");
		if (raw.length > MANIFEST_LIMIT) fail(`manifest.json 不超过 ${MANIFEST_LIMIT} 字节`, `${raw.length}`);
		let parsed: unknown;
		try { parsed = JSON.parse(raw.toString("utf8")); }
		catch (error) { throw new Error(`期望：包内 manifest 是合法 JSON；实际：${message(error)}`); }
		parsePluginManifest(parsed, record.id as string, appVersion);
		packageManifest = parsed as Record<string, unknown>;
		return `manifest.json ${raw.length} 字节，宿主解析器接受`;
	});

	// 7 manifest 与 release 一致
	run("manifest 与 release 一致", () => {
		const packaged = packageManifest;
		const current = listing;
		if (!packaged || !current) throw new Error("无法执行：包内 manifest 检查未通过");
		const release = releaseOf();
		for (const key of ["version", "apiVersion", "minAppVersion"] as const) {
			if (packaged[key] !== release[key]) {
				fail(`包内 manifest 的 ${key} 等于 listing.releases[0].${key}（${JSON.stringify(release[key])}）`, JSON.stringify(packaged[key]) ?? "undefined");
			}
		}
		for (const key of ["name", "description"] as const) {
			if (packaged[key] !== current[key]) {
				fail(`包内 manifest 的 ${key} 等于 listing.${key}（${JSON.stringify(current[key])}）`, JSON.stringify(packaged[key]) ?? "undefined");
			}
		}
		return "version、apiVersion、minAppVersion、name、description 均一致";
	});

	// 8 入口文件
	run("入口文件", () => {
		const parsedMembers = members;
		const packaged = packageManifest;
		if (!parsedMembers || !packaged) throw new Error("无法执行：包内 manifest 检查未通过");
		for (const key of ["main", "backend", "styles"] as const) {
			const entry = packaged[key];
			// 未声明的入口文件不参与判定（与宿主安装链一致）。
			if (typeof entry !== "string" || !entry) continue;
			const content = parsedMembers.get(entry);
			if (!content) fail(`入口文件 ${entry} 存在于包内`, "不存在");
			if (!content.length) fail(`入口文件 ${entry} 非空`, "为空");
		}
		return "入口文件齐备且非空";
	});

	// 9 仅 id 被改写
	run("仅 id 被改写", () => {
		const record = manifest;
		const packaged = packageManifest;
		if (!record || !packaged) throw new Error("无法执行：包内 manifest 检查未通过");
		const sourcePath = path.resolve(manifestDirectory, record.sourceManifest as string);
		if (!fs.existsSync(sourcePath)) fail(`源 manifest 存在（${record.sourceManifest}）`, "文件不存在");
		let source: unknown;
		try { source = JSON.parse(fs.readFileSync(sourcePath, "utf8")); }
		catch (error) { throw new Error(`期望：源 manifest 是合法 JSON；实际：${message(error)}`); }
		if (!source || typeof source !== "object" || Array.isArray(source)) fail("源 manifest 是 JSON 对象", JSON.stringify(source) ?? "null");
		const sourceRecord = source as Record<string, unknown>;
		for (const key of new Set([...Object.keys(sourceRecord), ...Object.keys(packaged)])) {
			// id 是唯一允许改写的字段。
			if (key === "id") continue;
			if (sourceRecord[key] !== packaged[key]) {
				fail(`除 id 外逐字段相等（${key}）`, `包内 ${JSON.stringify(packaged[key]) ?? "undefined"}，源 ${JSON.stringify(sourceRecord[key]) ?? "undefined"}`);
			}
		}
		return `与源 manifest ${record.sourceManifest} 除 id 外逐字段相等`;
	});

	// 10 尺寸上限
	run("尺寸上限", () => {
		const record = manifest;
		if (!record) throw new Error("无法执行：清单结构检查未通过");
		if (files.length > MAX_ENTRIES) fail(`成员数不超过 ${MAX_ENTRIES}`, `${files.length}`);
		let total = 0;
		for (const item of files) {
			if (item.bytes > FILE_LIMIT) fail(`单文件不超过 ${FILE_LIMIT} 字节`, `${item.name} 为 ${item.bytes}`);
			total += item.bytes;
		}
		if (total > EXPANDED_LIMIT) fail(`累计不超过 ${EXPANDED_LIMIT} 字节`, `${total}`);
		return `${files.length} 个成员，累计 ${total} 字节`;
	});

	const failures = checks.filter(check => !check.ok).map(check => check.name);
	return { ok: failures.length === 0, checks, failures };
}

/** 命令行参数：<release-manifest.json> [--app-version <version>]。 */
function parseArguments(argv: string[]): { manifestPath: string; appVersion: string | null } {
	let manifestPath = "";
	let appVersion: string | null = null;
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index]!;
		if (argument === "--app-version") {
			const value = argv[++index];
			if (!value) throw new Error('Missing value for "--app-version".');
			appVersion = value;
			continue;
		}
		if (argument.startsWith("--app-version=")) { appVersion = argument.slice("--app-version=".length); continue; }
		if (argument.startsWith("-")) throw new Error(`Unknown argument: ${argument}`);
		if (manifestPath) throw new Error(`Unexpected argument: ${argument}`);
		manifestPath = argument;
	}
	if (!manifestPath) throw new Error("Usage: tsx scripts/check-community-plugin.ts <release-manifest.json> [--app-version <version>]");
	return { manifestPath, appVersion };
}

/** 宿主基线版本：缺省取根 package.json 的 version。 */
function defaultAppVersion(): string {
	const record = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8")) as { version?: unknown };
	if (typeof record.version !== "string" || !record.version) throw new Error("The root package.json has no version.");
	return record.version;
}

/** 保留 ID 集合：取自仓库根的 core-plugins.json。 */
function reservedIds(): string[] {
	const ids = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "core-plugins.json"), "utf8"));
	if (!Array.isArray(ids)) throw new Error("core-plugins.json must be an array.");
	return ids.map(id => String(id));
}

/** 末尾摘要里的发布信息；清单读不出来时给出占位。 */
function releaseSummary(manifestPath: string): { asset: string; tag: string; sha256: string; listing: unknown } {
	try {
		const record = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, any>;
		const listing = record.listing as Record<string, any> | undefined;
		const release = Array.isArray(listing?.releases) ? listing.releases[0] : undefined;
		return {
			asset: typeof record.zip === "string" ? record.zip : String(release?.asset ?? "(unknown)"),
			tag: typeof release?.tag === "string" ? release.tag : "(unknown)",
			sha256: typeof record.sha256 === "string" ? record.sha256 : String(release?.sha256 ?? "(unknown)"),
			listing: listing ?? null,
		};
	} catch {
		return { asset: "(unknown)", tag: "(unknown)", sha256: "(unknown)", listing: null };
	}
}

/** 命令行入口：打印逐项结果与摘要，返回退出码。 */
export function main(argv: string[] = process.argv.slice(2)): number {
	let options: { manifestPath: string; appVersion: string | null };
	try { options = parseArguments(argv); }
	catch (error) { process.stderr.write(`${message(error)}\n`); return 2; }
	const manifestPath = path.resolve(process.cwd(), options.manifestPath);
	// 清单文件必须可读：读不到即用法级错误。
	try { fs.readFileSync(manifestPath); }
	catch { process.stderr.write(`Cannot read the release manifest: ${manifestPath}\n`); return 2; }
	let appVersion: string;
	let coreIds: string[];
	try {
		appVersion = options.appVersion ?? defaultAppVersion();
		coreIds = reservedIds();
	} catch (error) { process.stderr.write(`${message(error)}\n`); return 2; }

	const result = checkCommunityRelease({ manifestPath, appVersion, coreIds });
	for (const check of result.checks) process.stdout.write(`${check.ok ? "PASS" : "FAIL"} ${check.name}：${check.detail}\n`);
	// 末尾摘要：asset、tag、sha256 与可直接复制的 listing JSON。
	const summary = releaseSummary(manifestPath);
	process.stdout.write(
		`\n发布摘要：\nasset: ${summary.asset}\ntag: ${summary.tag}\nsha256: ${summary.sha256}\nlisting:\n${JSON.stringify(summary.listing, null, 2)}\n`,
	);
	return result.ok ? 0 : 1;
}

// 仅在作为主模块执行时运行命令行入口；被 import 时只提供导出。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exitCode = main();
}
