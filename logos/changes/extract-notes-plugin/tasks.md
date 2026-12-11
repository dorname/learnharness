# 实现任务

## [delta] 规格变更
- [x] 产出 delta 文件到 `deltas/prd/1-product-requirements/core-01-requirements.md` — S01、S02 的痛点、场景与验收条件标记为已迁出并指向插件仓库，保留产品背景
- [x] 产出 delta 文件到 `deltas/prd/2-product-design/1-feature-specs/core-S01-notes.md` — 整篇替换为迁出说明
- [x] 产出 delta 文件到 `deltas/prd/2-product-design/1-feature-specs/core-S02-notes-community-release.md` — 整篇替换为迁出说明
- [x] 产出 delta 文件到 `deltas/test/core-S01-test-cases.md` — 定位改为联调回归，涉及插件路径的用例行按新布局改写（用例 ID 全部保留）
- [x] 产出 delta 文件到 `deltas/test/core-S02-test-cases.md` — 定位改为联调回归，涉及插件路径、一键命令与核心登记的用例行按新布局改写（用例 ID 全部保留）

把五份规格的迁移时副本写入插件仓库 `docs/specs/` 并提交，属 `[code]` 阶段的实施步骤，不是 delta。

## [code] 代码实现
（本段在 plan 段留空：本提案需要代码实现（删除插件本体与登记、四个宿主侧测试文件改为读取外部插件仓库），但 `[code]` 切片由 merge 后的 `slice-planner` 基于已合并规格和真实 UT/ST ID 统一规划。此处仅保留 `## [code]` 标题，勿提前填写切片项。）

