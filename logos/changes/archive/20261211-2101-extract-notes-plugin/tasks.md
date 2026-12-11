# 实现任务

## [delta] 规格变更
- [x] 产出 delta 文件到 `deltas/prd/1-product-requirements/core-01-requirements.md` — S01、S02 的痛点、场景与验收条件标记为已迁出并指向插件仓库，保留产品背景
- [x] 产出 delta 文件到 `deltas/prd/2-product-design/1-feature-specs/core-S01-notes.md` — 整篇替换为迁出说明
- [x] 产出 delta 文件到 `deltas/prd/2-product-design/1-feature-specs/core-S02-notes-community-release.md` — 整篇替换为迁出说明
- [x] 产出 delta 文件到 `deltas/test/core-S01-test-cases.md` — 定位改为联调回归，涉及插件路径的用例行按新布局改写（用例 ID 全部保留）
- [x] 产出 delta 文件到 `deltas/test/core-S02-test-cases.md` — 定位改为联调回归，涉及插件路径、一键命令与核心登记的用例行按新布局改写（用例 ID 全部保留）

把五份规格的迁移时副本写入插件仓库 `docs/specs/` 并提交，属 `[code]` 阶段的实施步骤，不是 delta。

## [code] 代码实现

- [x] 单切片（六维评分 9 分，达大任务门槛。原拟按「运行时联调」「发布链联调 + 移出本体」拆两片，但两片共用 tests/notes-build.ts 这一个辅助模块与同一条上报链，不属于任何切片的基线用例 UT-S02-04、06、07、08 又与第二片的用例同在 tests/notes-community-release.test.ts，逐片确认时无法各自闭环，按「不确定能否各自闭环一律合并」并为一片）：① tests/notes-build.ts 负责定位插件仓库（环境变量 LEARNHARNESS_NOTES_PLUGIN_DIR，缺省取同级目录 ../learnharness-note-plugin）、新鲜构建、在系统临时目录的插件副本里运行插件包内用例（子进程带 OPENLOGOS_PROJECT_ROOT 与指向本仓库 node_modules 的 NODE_PATH），并导出 reported（加载插件上报器前把本仓库指定为结果归属项目；插件仓库不可用时把用例登记为跳过并写明原因）；② tests/notes-plugin.test.ts、tests/notes-plugin-ui.test.tsx、tests/notes-community-release.test.ts 改为从插件仓库取上报器、后端、前端入口、样式表、打包器与发布材料，与核心登记相关的对照用例改用 core-plugins.json 里的真实核心 ID，UT-S02-11 改为断言插件仓库的 release/test 脚本与新版 RELEASE.md 的十个章节；③ 删除 plugins/notes/ 整个目录，core-plugins.json 去掉 notes，package.json 去掉 plugins:release-community，tests/desktop-payload.test.ts 的核心插件清单恢复为上游写法；④ 插件仓库侧：tests/reporter.cjs 支持 OPENLOGOS_PROJECT_ROOT，新增 docs/specs/（五份规格的迁移时副本与差异说明），均已提交推送。删后续自检：单片包含全部实现，本仓库不再含插件源码后全量 verify 仍绿，产出可观察——宿主级联调测试全部针对插件仓库运行。同步 UT/ST + reporter（覆盖 UT-S01-12、ST-S01-06、ST-S01-07、UT-S02-01、02、03、05、09、10、11、12、ST-S02-01、02、03、04、05；插件包内用例 UT-S01-01~13、ST-S01-01~05 与基线用例 UT-S02-04、06、07、08 继续经同一条上报链上报）