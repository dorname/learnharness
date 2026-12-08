// 构建脚本：notes 插件无第三方运行时依赖，dist/ 只是源码入口的拷贝。
// 构建结束前必须自证两件事：dist/backend.cjs 能被真实 require（无 MODULE_NOT_FOUND），
// 且 dist/ 不含宿主 scripts/build-core-plugins.mjs 的 safeTree 禁止项。
import { copyFile, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// 与宿主 scripts/build-core-plugins.mjs 的 safeTree 保持一致的禁止项
const FORBIDDEN_NAME = /^(data|core-plugin-data|node_modules|src|tests|\.sdk|\.git)$/;
const FORBIDDEN_SECRET = /^(\.env($|\.)|auth\.json($|\.)|(chatgpt|github-copilot|xai)-credentials\.json)/;
const FORBIDDEN_SUFFIX = /\.(ts|tsx)$/;
const FORBIDDEN_MANIFEST = /^(package|package-lock)\.json$/;

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, 'dist');
try {
  if ((await lstat(out)).isSymbolicLink()) throw new Error('Refusing to build into a linked directory.');
  try { await lstat(path.join(out, 'data')); throw new Error('Refusing to build over plugin data. Move it to a safe location first.'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
} catch (error) { if (error.code !== 'ENOENT') throw error; }
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await Promise.all([
  copyFile(path.join(root, 'src/main.js'), path.join(out, 'main.js')),
  copyFile(path.join(root, 'src/backend.cjs'), path.join(out, 'backend.cjs')),
  // backend.cjs 以 require('./store.cjs') 引用账本实现，漏拷会让宿主加载即 MODULE_NOT_FOUND
  copyFile(path.join(root, 'src/store.cjs'), path.join(out, 'store.cjs')),
  copyFile(path.join(root, 'src/styles.css'), path.join(out, 'styles.css')),
  copyFile(path.join(root, 'manifest.json'), path.join(out, 'manifest.json')),
]);

// 自证一：dist/ 不得含 safeTree 禁止项
async function assertSafeTree(directory) {
  for (const name of await readdir(directory)) {
    if (FORBIDDEN_NAME.test(name) || FORBIDDEN_SECRET.test(name) || FORBIDDEN_SUFFIX.test(name) || FORBIDDEN_MANIFEST.test(name)) {
      throw new Error(`Refusing unsafe Core package content: ${path.join(directory, name)}`);
    }
    const stat = await lstat(path.join(directory, name));
    if (stat.isSymbolicLink()) throw new Error(`Unsafe Core package file: ${path.join(directory, name)}`);
    if (stat.isDirectory()) await assertSafeTree(path.join(directory, name));
  }
}
await assertSafeTree(out);

// 自证二：真实 require 一次 dist/backend.cjs，确认依赖完整且导出 activate
const require = createRequire(import.meta.url);
const backend = require(path.join(out, 'backend.cjs'));
if (typeof backend.activate !== 'function') throw new Error('dist/backend.cjs does not export activate().');

console.log(`Built ${out}`);
