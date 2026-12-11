# 实现任务

## [delta] 规格变更
- [x] 产出 delta 文件到 `deltas/prd/1-product-requirements/core-01-requirements.md` — S01、S02 的痛点、场景与验收条件标记为已迁出并指向插件仓库，保留产品背景
- [x] 产出 delta 文件到 `deltas/prd/2-product-design/1-feature-specs/core-S01-notes.md` — 整篇替换为迁出说明
- [x] 产出 delta 文件到 `deltas/prd/2-product-design/1-feature-specs/core-S02-notes-community-release.md` — 整篇替换为迁出说明
- [x] 产出 delta 文件到 `deltas/test/core-S01-test-cases.md` — 定位改为联调回归，涉及插件路径的用例行按新布局改写（用例 ID 全部保留）
- [x] 产出 delta 文件到 `deltas/test/core-S02-test-cases.md` — 定位改为联调回归，涉及插件路径、一键命令与核心登记的用例行按新布局改写（用例 ID 全部保留）

把五份规格的迁移时副本写入插件仓库 `docs/specs/` 并提交，属 `[code]` 阶段的实施步骤，不是 delta。

## [code] 代码实现

- [x] 切片1（联调·运行时）：把「真实宿主加载插件」这条链改接到外部插件仓库。tests/notes-build.ts 负责定位插件仓库（环境变量 LEARNHARNESS_NOTES_PLUGIN_DIR，缺省取同级目录 ../learnharness-note-plugin）、新鲜构建、在系统临时目录的插件副本里运行插件包内用例（子进程带 OPENLOGOS_PROJECT_ROOT 与指向本仓库 node_modules 的 NODE_PATH），并提供 reported（插件仓库不可用时把用例登记为跳过并写明原因）；tests/notes-plugin.test.ts 与 tests/notes-plugin-ui.test.tsx 改用它取上报器、后端、前端入口与样式表，不再引用 plugins/notes；插件仓库的 tests/reporter.cjs 支持 OPENLOGOS_PROJECT_ROOT（提交并推送）。插件本体此片不删，所以只做这一片时发布链测试照常通过。删后续自检：去掉切片2 后全量 verify 仍绿（发布链测试继续读 plugins/notes），且本片产出可观察——宿主级测试开始针对插件仓库运行。同步 UT/ST + reporter（改写用例 UT-S01-12、ST-S01-06、ST-S01-07；插件包内用例 UT-S01-01~13、ST-S01-01~05 继续经本片的上报链上报）
- [x] 切片2（联调·发布链 + 移出本体，依赖切片1）：tests/notes-community-release.test.ts 改接外部插件仓库——发布 README 取插件仓库根 README.md，与核心登记相关的对照用例改用 core-plugins.json 里的真实核心 ID，UT-S02-11 改为断言插件仓库的 release/test 脚本与新版 RELEASE.md 的十个章节；随后删除 plugins/notes/ 整个目录，core-plugins.json 去掉 notes，package.json 去掉 plugins:release-community（三者必须同片完成，否则 plugins:build-core 报目录与清单不一致）；tests/desktop-payload.test.ts 里写死的核心插件清单恢复为上游写法；把五份规格的迁移时副本（取合并前版本，还原标题层级）写入插件仓库 docs/specs/ 并提交推送。删后续自检：本片依赖切片1、排在其后，自身闭环——做完后本仓库不再含插件源码，全量 verify 仍绿。同步 UT/ST + reporter（覆盖 UT-S02-01、02、03、05、09、10、11、12、ST-S02-01、02、03、04、05）