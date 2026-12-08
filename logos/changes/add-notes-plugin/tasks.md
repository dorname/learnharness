# 实现任务

## [delta] 规格变更
- [x] 产出 delta 文件到 `deltas/prd/1-product-requirements/core-01-requirements.md` — CREATE S01「笔记捕获与整理」需求文档（场景定义 + GIVEN/WHEN/THEN 验收条件）
- [x] 产出 delta 文件到 `deltas/prd/2-product-design/1-feature-specs/core-S01-notes.md` — CREATE 功能规格（四能力交互设计：笔记库视图/多入口捕获/agent 代记/AI 整理）
- [x] 产出 delta 文件到 `deltas/test/core-S01-test-cases.md` — CREATE UT-S01-xx / ST-S01-xx 测试用例

## [code] 代码实现

- [ ] 单切片（六维评分 6 分非大任务，且插件四能力互相咬合不宜横切，删后续证伪门通过）：完整实现 notes 插件——manifest.json + backend.cjs/store.cjs（notes.jsonl 追加账本/folders.json 原子写/tombstone 删除/ctx.handle 私有 RPC/标准 activate 清理契约/save_note 工具与指令/ctx.inference 单次整理/导出 md/溯源生成/中止协作/notes-changed 广播）+ main.js 前端（registerView 三区重绘隔离视图：mountTree 真实计数与多级文件夹/插件自有 textarea 多行编辑器与自动保存/mountMarkdown 预览与整理对照/本地搜索与来源筛选/多入口捕获与独立快捷键/导出下载引导）+ styles.css + core-plugins.json 登记 + plugins/notes/tests/ 与根 tests/notes-plugin.test.ts、tests/notes-plugin-ui.test.tsx 真实宿主集成测试与 OpenLogos reporter（结果写 logos/resources/verify/test-results.jsonl）（覆盖 UT-S01-01、UT-S01-02、UT-S01-03、UT-S01-04、UT-S01-05、UT-S01-06、UT-S01-07、UT-S01-08、UT-S01-09、UT-S01-10、UT-S01-11、UT-S01-12、UT-S01-13、ST-S01-01、ST-S01-02、ST-S01-03、ST-S01-04、ST-S01-05、ST-S01-06、ST-S01-07、ST-S01-08、ST-S01-09）