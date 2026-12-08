---
slug: 1-notes-plugin
outcome: done
updated_unix: 1796749761
turn: 1
verified: verified
protocol: malp/v1
---

# 结果：1-notes-plugin

## 结果摘要

按提案 `add-notes-plugin` 的 `slice-01-notes-plugin` 单切片落地 `notes` 插件：新增
`plugins/notes/`（manifest + `src/backend.cjs` 追加式 JSONL 账本 / `folders.json` 原子写 /
tombstone 删除 / `save_note` 工具与指令 / `ctx.inference` 单次整理 / 导出 md / 溯源 / 中止协作 +
`src/main.js` 三区视图 `mountTree`+`mountComposer`+`mountMarkdown` + 顶栏/侧栏捕获动作 +
`openDialog` 两步确认 + `src/styles.css`），并在 `core-plugins.json` 登记 `notes`。
`plugins/notes/tests/` 覆盖 UT-S01-01~11 与 ST-S01-01~05 共 16 例，全部经 OpenLogos reporter
写入 `logos/resources/verify/test-results.jsonl`。

关键决策：① 插件零运行时依赖（前端零 import、后端只用 Node 内置），`npm run build` 为纯拷贝，
不依赖 `plugins/notes/node_modules`；② 后端拆出 `src/store.cjs` 承担账本读写，写路径注入
`beforeAppend` 故障钩子，使「原子写无半写状态」可被确定性地验证；③ `notes.refine` 只返回预览，
落库由前端 `openDialog` 对照确认后显式 `notes.update`，满足两步确认语义；④ `session_id` 一律取自
注入上下文（`context.chatId`），模型申报值被忽略。

影响面：新增 `plugins/notes/**`；改动 `core-plugins.json`（登记）与 `tests/desktop-payload.test.ts`
（打包清单新增 `notes`，与目录登记同步）；未触碰宿主源码。

## 变更文件清单

- `plugins/notes/manifest.json` — 插件清单（apiVersion 1 / id `notes` / minAppVersion 0.8.0）。
- `plugins/notes/package.json`、`plugins/notes/package-lock.json` — 零依赖包与锁文件（`scripts/setup-plugins.mjs` 要求锁文件）。
- `plugins/notes/src/backend.cjs` — 后端：`ctx.handle` 私有 RPC（notes.list/create/update/delete、folder.create/rename/delete、export、refine）、`save_note` 工具与 `registerInstructions`、`ctx.inference` 单次整理、`ctx.dataDirectory` 导出、中止协作检查。
- `plugins/notes/src/store.cjs` — 追加式 `notes.jsonl` 账本（读时按 id 合并取最新、坏行跳过）、`folders.json` 原子替换写、tombstone 删除、写前故障注入钩子。
- `plugins/notes/src/main.js` — 前端：笔记库三区视图（文件夹树 / 列表 / 编辑预览）、`open-notes`（侧栏）与 `capture-note`（顶栏 teaching/practice）动作、笔记/文件夹右键菜单（`openMenu`）、AI 整理两步确认对话框、导出与删除对话框。
- `plugins/notes/src/styles.css` — 使用宿主变量（`--foreground`/`--background`/`--border`）的作用域样式。
- `plugins/notes/scripts/build.mjs`、`plugins/notes/scripts/clean-results.mjs` — 构建（纯拷贝，拒绝符号链接 dist 与 dist/data）与测试前清空 reporter 结果文件。
- `plugins/notes/tests/reporter.cjs` — OpenLogos reporter：每例追加一行 JSONL 到 `logos/resources/verify/test-results.jsonl`。
- `plugins/notes/tests/backend.test.cjs` — UT-S01-01~11、ST-S01-02、ST-S01-04。
- `plugins/notes/tests/ui-fixture.cjs` — 前端 fixture：linkedom 假 DOM + 受控宿主控件（mountButton/mountBadge/mountComposer/mountMarkdown/mountTree/openDialog/openMenu）+ 内存态后端。
- `plugins/notes/tests/frontend.test.cjs` — ST-S01-01、ST-S01-03、ST-S01-05。
- `plugins/notes/README.md` — 插件说明（构建、使用、禁用语义、数据布局、测试）。
- `core-plugins.json` — 登记 `notes`。
- `tests/desktop-payload.test.ts` — 桌面打包期望的 Core 插件目录清单同步加入 `notes`。
- `logos/resources/verify/test-results.jsonl` — 16 条执行结果（reporter 产物）。
- `result.md` — 本交付物。

## 验证记录

命令均按 operator 资源约束限流（`nice -n 19` + `--test-concurrency=8`）。

1. 插件用例（16/16 绿，reporter 同步落盘）
   ```
   cd plugins/notes && node scripts/clean-results.mjs \
     && nice -n 19 node --test --test-concurrency=8 tests/*.test.cjs
   ```
   → `# tests 16 / # pass 16 / # fail 0`；`logos/resources/verify/test-results.jsonl` 恰好 16 行，
   id 集合为 `UT-S01-01…UT-S01-11` + `ST-S01-01…ST-S01-05`，status 全为 `pass`。

2. 宿主全量用例（无回归）
   ```
   NODE_ENV=test nice -n 19 npx tsx --test --test-concurrency=8 tests/*.test.ts tests/*.test.tsx
   ```
   → `# tests 5946 / # pass 5937 / # fail 4`。4 项失败为改动前既有失败（改动前以
   `git checkout core-plugins.json` 复跑同一命令得到同一组 4 项）：
   `desktop catalog GET settles repeated discovery failures`、
   `waits a cold 500ms, opens focus immediately…`、
   `installed Next forced-clone control…`、
   `main loader resolves Pi's import-only PUBLIC package exports…`。
   改动新增的失败（打包清单未含 `notes`）已由 `tests/desktop-payload.test.ts` 同步修复，
   该文件单独复跑 `# tests 15 / # pass 15 / # fail 0`。

3. 静态检查
   ```
   nice -n 19 npx eslint plugins/notes tests/desktop-payload.test.ts   # 无输出（0 问题）
   nice -n 19 npx tsc --noEmit                                          # 179 项既有报错，grep 无 notes 相关
   ```
   `tsc` 既有报错集中在 `plugins/ui-showcase/**`（缺 SDK 生成类型，本 checkout 未执行
   `npm run plugins:setup`），与本切片无关。

4. 打包契约自检（按 `scripts/build-core-plugins.mjs` 的校验逻辑逐项核对）
   ```
   cd plugins/notes && npm run build     # → dist/{manifest.json,main.js,backend.cjs,styles.css}
   ```
   → 用宿主 `parsePluginManifest` 校验 `manifest.json` 通过（id 与目录名一致、minAppVersion 0.8.0
   ≤ 宿主 0.8.0）；`dist/` 内无 `package.json`/`package-lock.json`/`src`/`tests`/`data`/`node_modules`
   等 `safeTree` 禁止项；`core-plugins.json` 已含 `notes`。
   说明：`npm run plugins:build-core` 未整体执行——本 checkout 所有插件均无 `node_modules`
   （`plugins:setup` 需联网），其余 4 个插件的构建与本切片无关且非本次可解。

5. 关键人工核对：`main.js` 的 `mountBadge` 调用曾误传 `signal` 而非 `{ signal }`、
   `listRoot`/`editorRoot` 曾声明未赋值，均由前端用例暴露并已修正；`linkedom` 的
   `HTMLSelectElement.value` 只读，故在**测试 fixture** 侧补齐浏览器语义（插件代码本身使用标准
   DOM API，未为测试环境让步）。

## 好用性自评（operator 授权扩展第 8 条：以自评为准）

自评：**核心路径好用**（4/5）。捕获路径为「顶栏一键 → 预填摘录的对话框 → 确认」，学习者无需输入
即可存下要点，摘录可改；笔记库三区布局与「树 / 列表 / 编辑预览」心智一致，来源徽标让会话笔记一眼可辨；
AI 整理是原文/整理后左右对照的两步确认，误用风险低；文件夹与笔记的右键菜单把「归类」压缩到一次点击。
扣分点：① 空态的「从当前会话捕获」按钮未做——笔记库视图拿不到会话快照，故只保留引导文案；
② 尚无搜索/按标签筛选（v1 规格未要求，tags 为保留字段）；
③ 「Move to folder」用对话框 + 下拉而非拖拽，批量归类偏慢。均不影响规格内验收条件。
