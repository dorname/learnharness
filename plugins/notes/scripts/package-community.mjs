#!/usr/bin/env node
// 社区发布包打包器：把插件构建产物写成「逐字节确定」的 ZIP 与发布清单。
//
// 设计约束（功能规格 §一「判据单一来源」）：
// - 本脚本只负责「按固定规则写出字节」，不判断包是否合规；合规由宿主既有解析器
//   readCommunityPluginZip / parsePluginManifest / parseCommunityFeed 裁决。
// - 只依赖 Node 内置模块，不引入第三方依赖；不读取 src/，也不自行构建。
// - ZIP 一律 stored（不压缩）且时间戳与属性固定，因此同样的输入永远得到同样的字节。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";

// 字节上限：与宿主 community-plugin-zip.ts 的读入上限保持同一口径。
const FILE_LIMIT = 16 * 1024 * 1024;
const EXPANDED_LIMIT = 48 * 1024 * 1024;
const ARCHIVE_LIMIT = 16 * 1024 * 1024;

// build.mjs safeTree 的禁止项（此处对密钥文件更严格：任意 *-credentials.json 都拒）。
const FORBIDDEN_NAME = /^(data|core-plugin-data|node_modules|src|tests|\.sdk|\.git)$/;
const FORBIDDEN_SECRET = /^(\.env($|\.)|auth\.json($|\.)|.*-credentials\.json$)/;
const FORBIDDEN_SUFFIX = /\.(ts|tsx)$/;
const FORBIDDEN_MANIFEST = /^(package|package-lock)\.json$/;

// 先构建提示：dist 缺失或为空时，提示用户先构建插件。
const BUILD_HINT = 'Run "npm --prefix plugins/notes run build" first.';

// ZIP 写入的固定字段（功能规格 §4.4）。
const VERSION_NEEDED = 20;
const VERSION_MADE_BY = 0x0314;
const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021;
// >>> 0：位移按 32 位有符号整数计算，转成无符号值才能写入 ZIP 字段。
const EXTERNAL_ATTRS = (0o100644 << 16) >>> 0;

// 插件根目录：以脚本所在位置解析（与 build.mjs 同法），不依赖进程工作目录。
const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** 校验发布配置的结构；不合法即抛错，由调用方决定退出码。 */
function validateConfig(config) {
	if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("The release config must be a JSON object.");
	for (const key of ["id", "repository", "author", "tagPrefix"]) {
		if (typeof config[key] !== "string") throw new Error(`The release config field "${key}" must be a string.`);
	}
	if (!config.id.trim()) throw new Error("The release config field \"id\" must not be empty.");
	if (!config.repository.trim()) throw new Error("The release config field \"repository\" must not be empty.");
	if (!config.author.trim()) throw new Error("The release config field \"author\" must not be empty.");
	// 宿主要求 tag 等于 version 或 v + version，故前缀只允许空串或 v。
	if (config.tagPrefix !== "" && config.tagPrefix !== "v") throw new Error("The release config field \"tagPrefix\" must be an empty string or \"v\".");
}

/** 逐段检查成员路径：禁止 data 段与 safeTree 的禁止项。 */
function assertSafeMemberPath(name) {
	for (const segment of name.split("/")) {
		if (segment === "data") throw new Error(`A package path segment must not be "data": ${name}`);
		if (FORBIDDEN_NAME.test(segment)) throw new Error(`Forbidden package directory name: ${name}`);
		if (FORBIDDEN_SECRET.test(segment)) throw new Error(`Forbidden secret file: ${name}`);
		if (FORBIDDEN_SUFFIX.test(segment)) throw new Error(`Forbidden source file: ${name}`);
		if (FORBIDDEN_MANIFEST.test(segment)) throw new Error(`Forbidden manifest file: ${name}`);
	}
}

/**
 * 收集 dist 根目录的普通文件与 assets/ 子树的普通文件。
 * 符号链接、assets/ 以外的子目录、空目录都按功能规格 §4.3 中止。
 */
function collectMembers(dist) {
	let stat;
	try { stat = fs.lstatSync(dist); }
	catch { throw new Error(`The build output directory does not exist: ${dist}. ${BUILD_HINT}`); }
	if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`The build output must be a real directory: ${dist}`);

	const members = [];
	let total = 0;
	const walk = (relative) => {
		const absolute = relative ? path.join(dist, ...relative.split("/")) : dist;
		for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
			const name = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.isSymbolicLink()) throw new Error(`Symbolic links are not allowed in the release package: ${name}`);
			if (entry.isDirectory()) {
				if (!relative && entry.name !== "assets") throw new Error(`Unexpected subdirectory in the release package: ${name}`);
				assertSafeMemberPath(name);
				walk(name);
				continue;
			}
			if (!entry.isFile()) throw new Error(`Unsupported file type in the release package: ${name}`);
			assertSafeMemberPath(name);
			const bytes = fs.readFileSync(path.join(dist, ...name.split("/")));
			if (bytes.length > FILE_LIMIT) throw new Error(`A package file exceeds the 16 MiB limit: ${name}`);
			total += bytes.length;
			if (total > EXPANDED_LIMIT) throw new Error(`The package content exceeds the 48 MiB limit: ${name}`);
			members.push({ name, bytes });
		}
	};
	walk("");
	if (!members.length) throw new Error(`The build output directory is empty: ${dist}. ${BUILD_HINT}`);
	return members;
}

/** 读取并校验包内 manifest；只允许改写 id，其余键序与取值原样保留。 */
function readPackageManifest(dist) {
	const manifestPath = path.join(dist, "manifest.json");
	let text;
	try { text = fs.readFileSync(manifestPath, "utf8"); }
	catch { throw new Error(`The build output has no manifest.json: ${manifestPath}`); }
	let parsed;
	try { parsed = JSON.parse(text); }
	catch { throw new Error(`manifest.json is not valid JSON: ${manifestPath}`); }
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`manifest.json must be a JSON object: ${manifestPath}`);
	for (const key of ["name", "version", "minAppVersion"]) {
		if (typeof parsed[key] !== "string" || !parsed[key].trim()) throw new Error(`Manifest ${key} is required to build the release listing.`);
	}
	if (typeof parsed.description !== "string" || !parsed.description.trim()) throw new Error("Manifest description is required to build the release listing.");
	if (!Number.isSafeInteger(parsed.apiVersion) || parsed.apiVersion < 1) throw new Error("Manifest apiVersion must be a positive integer.");
	return parsed;
}

/** 写出 stored 的 ZIP：字段固定、数据区连续、目录紧随其后、EOCD 收尾。 */
function buildZip(members) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const member of members) {
		const name = Buffer.from(member.name, "utf8");
		const checksum = crc32(member.bytes);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(VERSION_NEEDED, 4);
		local.writeUInt16LE(0, 6); // general purpose flags：无 data descriptor
		local.writeUInt16LE(0, 8); // compression method：stored
		local.writeUInt16LE(DOS_TIME, 10);
		local.writeUInt16LE(DOS_DATE, 12);
		local.writeUInt32LE(checksum, 14);
		local.writeUInt32LE(member.bytes.length, 18);
		local.writeUInt32LE(member.bytes.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(0, 28); // extra field 长度
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(VERSION_MADE_BY, 4);
		central.writeUInt16LE(VERSION_NEEDED, 6);
		central.writeUInt16LE(0, 8);
		central.writeUInt16LE(0, 10);
		central.writeUInt16LE(DOS_TIME, 12);
		central.writeUInt16LE(DOS_DATE, 14);
		central.writeUInt32LE(checksum, 16);
		central.writeUInt32LE(member.bytes.length, 20);
		central.writeUInt32LE(member.bytes.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt16LE(0, 30); // extra field 长度
		central.writeUInt16LE(0, 32); // file comment 长度
		central.writeUInt16LE(0, 34); // disk number start
		central.writeUInt16LE(0, 36); // internal file attributes
		central.writeUInt32LE(EXTERNAL_ATTRS, 38);
		central.writeUInt32LE(offset, 42);
		locals.push(local, name, member.bytes);
		centrals.push(central, name);
		offset += local.length + name.length + member.bytes.length;
	}
	const central = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(0, 4); // disk number
	end.writeUInt16LE(0, 6); // central directory 所在 disk
	end.writeUInt16LE(members.length, 8);
	end.writeUInt16LE(members.length, 10);
	end.writeUInt32LE(central.length, 12);
	end.writeUInt32LE(offset, 16);
	end.writeUInt16LE(0, 20); // comment 长度
	return Buffer.concat([...locals, central, end]);
}

/**
 * 打包一个社区发布包：不写磁盘，只返回可复现的字节与清单内容。
 *
 * @param {{ dist: string, config: Record<string, string> }} input 构建产物目录与发布配置
 * @returns {{ zip: Buffer, manifest: Record<string, any>, listing: Record<string, any>, files: { name: string, bytes: number, sha256: string }[] }}
 */
export function packageCommunity({ dist, config } = {}) {
	if (typeof dist !== "string" || !dist.trim()) throw new Error("packageCommunity requires the build output directory path.");
	validateConfig(config);

	const members = collectMembers(dist);
	const source = readPackageManifest(dist);
	// 只改写 id：其余键、键序与取值原样保留。
	const manifest = { ...source, id: config.id };
	const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	const packed = members.map(member => (member.name === "manifest.json" ? { name: member.name, bytes: manifestBytes } : member));
	// 成员顺序 = 成员名码点升序；不写目录条目。
	packed.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

	const zip = buildZip(packed);
	if (zip.length > ARCHIVE_LIMIT) throw new Error(`The release archive exceeds the 16 MiB limit: ${zip.length} bytes.`);

	const digest = sha256(zip);
	// 秒级 UTC：宿主要求 publishedAt 与 toISOString().replace(".000Z","Z") 逐字相等。
	const publishedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
	const asset = `${config.id}-${manifest.version}.zip`;
	const listing = {
		id: config.id,
		name: manifest.name,
		author: config.author,
		description: manifest.description,
		repository: config.repository,
		releases: [{
			version: manifest.version,
			apiVersion: manifest.apiVersion,
			minAppVersion: manifest.minAppVersion,
			publishedAt,
			tag: `${config.tagPrefix}${manifest.version}`,
			asset,
			sha256: digest,
		}],
	};
	const files = packed.map(member => ({ name: member.name, bytes: member.bytes.length, sha256: sha256(member.bytes) }));
	return { zip, manifest, listing, files };
}

/** 命令行参数：--dist / --out；缺省时以插件目录为基准，显式相对路径以进程工作目录为基准。 */
function parseArguments(argv) {
	const options = { dist: null, out: null };
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		if (argument === "--dist" || argument === "--out") {
			const value = argv[++index];
			if (!value) throw new Error(`Missing value for ${argument}.`);
			options[argument === "--dist" ? "dist" : "out"] = value;
			continue;
		}
		if (argument.startsWith("--dist=")) { options.dist = argument.slice("--dist=".length); continue; }
		if (argument.startsWith("--out=")) { options.out = argument.slice("--out=".length); continue; }
		throw new Error(`Unknown argument: ${argument}`);
	}
	return options;
}

/** 先写临时文件，全部成功后再落最终文件名；失败时不留下半成品。 */
function writeOutputs(outDirectory, outputs) {
	fs.mkdirSync(outDirectory, { recursive: true });
	const temporaries = [];
	const published = [];
	try {
		for (const output of outputs) {
			const temporary = path.join(outDirectory, `${output.name}.tmp-${process.pid}`);
			fs.writeFileSync(temporary, output.bytes);
			temporaries.push({ temporary, final: path.join(outDirectory, output.name) });
		}
		for (const entry of temporaries) {
			fs.renameSync(entry.temporary, entry.final);
			published.push(entry.final);
		}
	} catch (error) {
		for (const entry of temporaries) { try { fs.rmSync(entry.temporary, { force: true }); } catch { /* 清理失败不掩盖原始错误。 */ } }
		for (const file of published) { try { fs.rmSync(file, { force: true }); } catch { /* 清理失败不掩盖原始错误。 */ } }
		throw error;
	}
}

/** 命令行入口：把打包结果落到输出目录。 */
export function main(argv = process.argv.slice(2)) {
	let options;
	try { options = parseArguments(argv); }
	catch (error) {
		process.stderr.write(`${error.message}\n`);
		return 2;
	}
	const dist = options.dist ? path.resolve(process.cwd(), options.dist) : path.join(pluginRoot, "dist");
	const out = options.out ? path.resolve(process.cwd(), options.out) : path.join(pluginRoot, "build", "community");
	let packaged;
	try {
		const config = JSON.parse(fs.readFileSync(path.join(pluginRoot, "community-release.json"), "utf8"));
		packaged = packageCommunity({ dist, config });
	} catch (error) {
		process.stderr.write(`${error.message}\n`);
		return 1;
	}
	const { zip, manifest, listing, files } = packaged;
	const releaseManifest = {
		schemaVersion: 1,
		id: listing.id,
		version: manifest.version,
		generatedAt: listing.releases[0].publishedAt,
		zip: listing.releases[0].asset,
		bytes: zip.length,
		sha256: listing.releases[0].sha256,
		// 构建输入的源 manifest（dist 的上一级目录），供自检核对「仅 id 被改写」。
		sourceManifest: path.relative(out, path.join(path.dirname(dist), "manifest.json")).split(path.sep).join("/"),
		files,
		listing,
	};
	try {
		writeOutputs(out, [
			{ name: listing.releases[0].asset, bytes: zip },
			{ name: "release-manifest.json", bytes: Buffer.from(`${JSON.stringify(releaseManifest, null, 2)}\n`, "utf8") },
		]);
	} catch (error) {
		process.stderr.write(`${error.message}\n`);
		return 1;
	}
	process.stdout.write(`Wrote ${listing.releases[0].asset} (${zip.length} bytes) and release-manifest.json to ${out}\n`);
	return 0;
}

// 仅在作为主模块执行时运行命令行入口；被 import 时只提供导出。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exitCode = main();
}
