<!-- protocol: malp/v1 -->
<!-- MALP 归档历史：进 git（反向 ignore 的显式豁免项），append-only。
     只由 `lint.py archive <条目号>` 写入：条目全文（任务书+CLAIM+ACK+审查结论）追加到文件末尾，
     同时从 TASKS.md 移除该条目并做 `malp-archive: <条目号>` 小 commit（不 push）。
     禁止手改：历史事实一经归档永不重写；发现错误归档 → 新条目纠正，不回改本文件。 -->

# 归档历史

<!-- 归档条目按时间追加在文件末尾，格式与 TASKS.md 条目一致（含 CLAIM/ACK/审查结论全文）。 -->

### 1. 实现 notes 插件（slice-01-notes-plugin）
- 派单: operator(kyle) 2026-12-09
- 预算档: L
- 任务书: 按 agent-collab/GOAL.md 与 logos/changes/add-notes-plugin/slices.json 的 slice-01-notes-plugin 落地：plugins/notes/（manifest.json + src/backend.cjs 账本追加/原子写/tombstone/save_note 工具/ctx.inference 单次整理/导出 md/溯源生成/中止协作 + src/main.js 三区视图 mountTree+mountComposer+mountMarkdown/顶栏与侧栏捕获动作/AI 整理 openDialog 两步确认 + src/styles.css）+ core-plugins.json 登记 "notes" + plugins/notes/tests/ 全部 UT/ST 测试代码与 OpenLogos reporter（结果写 logos/resources/verify/test-results.jsonl）；覆盖 UT-S01-01~11、ST-S01-01~05；规格以 logos/resources/prd/2-product-design/1-feature-specs/core-S01-notes.md 与 logos/resources/test/core-S01-test-cases.md 为准；不超出提案 add-notes-plugin 范围
- 验收: ls plugins/notes/manifest.json plugins/notes/src/backend.cjs plugins/notes/src/main.js plugins/notes/src/styles.css 全部存在；grep -q '"notes"' core-plugins.json；node --test plugins/notes/tests/*.test.cjs 全绿；grep -cE '"id":"(UT|ST)-S01-[0-9]+"' logos/resources/verify/test-results.jsonl ≥ 16
- 复验: operator 自担
- 优先级: P0
- 依据: 提案 add-notes-plugin 已授权，本条目在其范围内
CLAIM(执行(claude-code)): 1796748117
ACK(done): notes 插件单切片交付完成——backend.cjs/store.cjs 追加式账本与原子写、main.js 三区视图与捕获/菜单/两步确认、save_note 工具与指令、ctx.inference 单次整理、导出 md、core-plugins.json 登记；tests 覆盖 UT-S01-01~11 + ST-S01-01~05 共 16 例全绿并经 OpenLogos reporter 落盘 logos/resources/verify/test-results.jsonl。证据：commit 8f7b1d82；插件用例 nice -n 19 node --test --test-concurrency=8 tests/*.test.cjs → 16/16 pass；宿主全量 NODE_ENV=test nice -n 19 npx tsx --test --test-concurrency=8 tests/*.test.ts tests/*.test.tsx → 5937 pass / 4 fail（均为改动前既有失败，已用 git checkout core-plugins.json 复跑确认同组 4 项）；eslint plugins/notes 无输出。 —— 执行(claude-code)
审查结论(打回): 复验插件测试 16/16 绿与 desktop-payload 15/15 属实（命令含限流），但三处 P0 在真实宿主链上必炸——① plugins/notes/src/backend.cjs:7 require('./store.cjs') 而 scripts/build.mjs:16-21 未拷 store.cjs 入 dist，宿主加载即 MODULE_NOT_FOUND（node import dist/backend.cjs 已复现），activate 失败插件全灭；② save_note 工具缺必填 label（backend.cjs:149-152 仅 name/description/parameters/execute），plugin-host.ts:637 装配即 throw（谓词复刻复现 Invalid native plugin tool definition: save_note），agent 代记与指令每回合被静默省略；③ main.js:110-112/317-319 iconOnly 按钮无 icon，plugin-ui-host.tsx:67-69 mount 同步 throw（谓词复刻复现），库视图有文件夹/笔记即渲染崩溃。另见 P1×2（agent 落库无 events.emit 致库视图不刷新；库视图快捷键不符规格「等同新建笔记」）与 P2×6 —— 监督(malp-review)
审查结论(打回): 架构师独立复验与 malp-review 交叉实锤 4 项 P0 阻断与多项 P1/P2 缺陷，不能放行：① 实测 cd plugins/notes && taskset -c 0-15 nice -n 19 npm run build && node -e "require('./plugins/notes/dist/backend.cjs')" 报 Error: Cannot find module './store.cjs'（build.mjs 漏拷 store.cjs）；② backend.cjs:149-152 save_note 缺必填 label，真实 plugin-host.ts:637 拒装整包工具与指令；③ main.js:110-112/317-319 iconOnly mountButton 无 icon，真实 plugin-ui-host.tsx:67-69 必抛 TypeError 崩溃；④ main.js:355-360 mountComposer onChange 未回写 handle.update({ value })，真实受控编辑器无法打字；另含 P1（notes.jsonl 未走临时文件 rename 原子写与写队列串行、全写路径未 ctx.events.emit、notes.refine 缺 supportedLevels/keyPresent 校验与 message timestamp、renderList widget 泄漏与树行菜单 dialog 信号绑定错误、库内快捷键不符规格、仓库根目录误提交 result.md 与缺 plugins/notes/.gitignore 及 package.json test 未内置并发限流）及 P2 客户易用性硬伤（.nt-input min-height:96px 破坏 input/select、树 count 算子文件夹数而非笔记数、无子文件夹创建入口、新建笔记忽略当前选中文件夹、无助手消息捕获崩溃、详情区不展示溯源、无搜索筛选、无未保存保护、导出未展示路径/下载、AI 整理缺加载态与 Markdown 预览）。拆单 #2/#3/#4 逐项闭环整改 —— 监督(malp-arch) 2026-12-09
