# 变更提案：extract-notes-plugin

> module: core | created: 2026-12-11

## 变更原因
operator 于 2026-12-11 决定把 Notes 插件迁出本仓库独立维护：插件源码已迁入 `dorname/learnharness-note-plugin`（提交 `8d0e4a1`），v0.1.0 已发布 Release，社区目录收录申请已提交（amosblomqvist/learnharness#1309）；本仓库此后只负责与插件联调。当前本仓库仍保留一份插件副本 `plugins/notes/`，并在 `core-plugins.json` 登记为核心插件 `notes`。因为两份源码并存且只有插件仓库那份在更新 → 导致本仓库构建出的应用仍内置一份不再更新的核心版 Notes，与社区目录里只有 `notes-community` 的分发现状对不上，需求、功能规格与测试用例也仍把插件当作本仓库的在册能力 → 造成维护者要在两处改、使用者装到行为分叉的两个版本。本提案把插件本体从本仓库移除，把宿主侧已有的测试与自检脚本改成读取外部插件仓库的联调回归，并把规格标记为已迁出。

## 最小实现论证

> S35/S09：本段**不进 canonical 必填章节**——缺段、未填、占位残留三者均不触发任何检查。
> 它是自律提示，作用在设计发生**之前**；事后的规模信号由 change-lint 的观测 warning 承担。

- 先检索既有机制：
  1. **社区插件的安装通道**（目录安装与手动安装，`<learning data>/plugins/<id>/dist/`）：宿主已有，联调不需要本仓库持有插件源码——直接复用；
  2. **合规自检** `scripts/check-community-plugin.ts`：对任意社区插件通用，不含任何插件路径——原样保留；
  3. **宿主级测试** `tests/notes-plugin.test.ts`、`tests/notes-plugin-ui.test.tsx`、`tests/notes-community-release.test.ts`：已覆盖「真实宿主加载插件」「发布包经宿主校验链」「Browse 安装链」——保留，改为读取外部插件仓库；
  4. **`tests/notes-build.ts`**：已集中定义插件根目录与新鲜构建——多数用例只需改这一处。
- 为什么不能更小：
  - 只删不保留测试：宿主升级后（本次合并的上游就改了 `plugin-ui` 与社区目录模块）没有自动手段发现插件被改坏，联调退回纯手工；
  - 不删副本：两份源码并存，本仓库这份不再更新却仍被构建进应用；
  - 规格不迁：插件仓库没有设计依据，后续在插件仓库的改动无规格可循，本仓库却继续声称拥有该能力。
- 本提案主动砍掉的：
  - 在插件仓库接入 OpenLogos——另行决定，不在本次范围；
  - 历史核心版笔记数据到社区版的自动迁移——本机不存在此类数据；两版账本格式相同，手工复制 `notes.jsonl` 与 `folders.json` 即可；
  - 宿主运行时代码改动——联调不需要；
  - 把社区版 ID 改回 `notes`——v0.1.0 已发布，不回改；
  - 新增 CI 或自动拉取插件仓库的步骤——联调在有插件检出的机器上做。

## 变更类型
需求级（插件能力整体迁出本仓库：需求文档、功能规格、测试用例与代码同步收窄为联调范围；不涉及 API / DB / 部署。判断依据：本仓库的产品范围随之缩小，需求层先改，其余层跟着收窄）

## 变更范围
- 影响的需求文档：MODIFY `logos/resources/prd/1-product-requirements/core-01-requirements.md`（S01「笔记捕获与整理」与 S02「笔记插件社区发布」的场景、痛点、验收条件标记为已迁出并指向插件仓库；保留产品背景）
- 影响的功能规格：MODIFY `logos/resources/prd/2-product-design/1-feature-specs/core-S01-notes.md`、`logos/resources/prd/2-product-design/1-feature-specs/core-S02-notes-community-release.md`（整篇替换为迁出说明；权威规格复制到插件仓库 `docs/specs/`）
- 影响的业务场景：S01、S02——权威定义迁至插件仓库；本仓库保留两个场景号与其用例 ID，作为联调回归的追溯锚
- 影响的 API：无（不新增、不修改 HTTP API）
- 影响的 DB 表：无（无数据库）
- 影响的编排测试：无（`skip_phases` 含 scenario）
- 影响的测试用例：MODIFY `logos/resources/test/core-S01-test-cases.md`、`logos/resources/test/core-S02-test-cases.md`（定位改为「针对外部插件仓库的联调回归」；用例 ID 全部保留，涉及插件路径、一键命令与核心登记的用例行按新布局改写）
- 影响的代码：删除 `plugins/notes/` 整个目录；`core-plugins.json` 去掉 `notes`；`package.json` 去掉 `plugins:release-community`；修改 `tests/notes-build.ts`（定位外部插件仓库）、`tests/notes-plugin.test.ts`、`tests/notes-plugin-ui.test.tsx`、`tests/notes-community-release.test.ts`；`scripts/check-community-plugin.ts` 保留不改；`tests/desktop-payload.test.ts` 恢复上游的核心插件清单断言（上一提案为登记 `notes` 改过它，清单去掉 `notes` 后必须一并改回）
- 插件仓库侧的配套改动（随本提案实施，提交与推送在 `dorname/learnharness-note-plugin`，不进本仓库）：`tests/reporter.cjs` 支持环境变量 `OPENLOGOS_PROJECT_ROOT` 指定结果文件的归属项目；新增 `docs/specs/`（五份规格的迁移时副本与差异说明）；`DEVELOPMENT.md` 相应更新

## 部署影响
- 是否需要部署：否
- 部署原因：仓库级清理，没有部署对象。本仓库构建出的应用此后不再内置核心版 Notes，笔记能力改由社区目录安装 `notes-community`
- 影响环境：无
- 是否涉及数据迁移：否（不触碰 `<learning data>`；本机不存在核心版 Notes 的数据目录）
- 是否需要回滚预案：否（git 回退本提案的提交即可恢复）
- 是否需要 smoke：否（无部署对象即无 smoke 对象）

## UI/UX 变更声明

```yaml
ui_impact: false            # 模块 product_type 为 desktop（GUI 项目），但本提案不改任何视图、组件或样式源码；下线的是插件本身（其界面随插件一起移出），不产出原型
design_system_mode: generated   # generated | fallback（fallback 时须填 design_system_fallback_reason）
design_system_fallback_reason: ""
pages: []                   # 每项 {id, prototype: core-NN-<slug>.html, description}
```

## 决策澄清

```yaml
schema: openlogos/clarification@1
mode: adaptive
status: complete
impacts:
  data:
    status: none
    reason: "删除核心登记不触碰 <learning data>，社区版数据目录（plugins/notes-community/data）与核心版（core-plugin-data/notes）本就独立；2026-12-11 核实本机不存在 core-plugin-data/notes，没有需要迁移的数据"
  compatibility:
    status: none
    reason: "本仓库构建不再内置核心版 notes、notes 不再是保留 ID，是 operator「本仓库不再维护这部分内容，只是负责与插件联调」决定的直接结果；已发布的 notes-community 不受影响，宿主运行时与对外契约不改"
  security_privacy:
    status: none
    reason: "不新增数据流与凭证面；联调测试只读本机插件仓库、数据写系统临时目录、禁止真实网络（沿用既有约束）"
  public_release:
    status: none
    reason: "本提案不发布任何东西；插件仓库的 v0.1.0 Release 与社区收录申请（#1309）已由 operator 授权并完成，不因本提案变化"
  external_commitment:
    status: none
    reason: "不产生新的对外承诺；收录申请仍由上游维护者处理"
decisions:
  - id: C01
    category: product
    source: user
    choice: "主仓库清理范围：删除插件本体、核心登记与一键发布脚本；宿主侧测试与自检脚本保留，改为读取外部插件仓库的构建产物，作为联调回归"
    reason: "宿主升级后仍要能自动发现插件被改坏（operator 2026-12-11 在两个选项中选定「清理并保留联调测试」）"
  - id: C02
    category: product
    source: user
    choice: "S01/S02 的需求、功能规格、测试用例复制到插件仓库，主仓库侧标记为已迁出；插件仓库暂不接入 OpenLogos"
    reason: "插件此后在插件仓库演进，设计依据要跟着走（operator 2026-12-11 选定「随插件迁走」）"
  - id: C03
    category: ownership
    source: user
    choice: "插件源码唯一所在为 dorname/learnharness-note-plugin；本仓库不再修改插件本体"
    reason: "operator 原话「本仓库不再维护这部分内容，只是负责与插件联调」"
unresolved: []
defaults:
  - "联调测试定位插件仓库：先取环境变量 LEARNHARNESS_NOTES_PLUGIN_DIR（绝对路径），否则取本仓库的同级目录 ../learnharness-note-plugin；都找不到时三个测试文件整组跳过并打印原因，因此 fork 的 CI（无插件检出）不会失败，而 openlogos verify 需在设了该变量或有同级检出的环境下运行"
  - "历史核心版笔记不自动迁移：两版账本格式相同，手工复制 notes.jsonl 与 folders.json 到社区版数据目录即可"
  - "社区版 ID 保持 notes-community（v0.1.0 已发布），源 manifest 的 id 仍为 notes、打包时改写"
  - "用例 ID 全部保留，不新增不删除；ST-S02-03（与核心 notes 并存）靠夹具模拟，不依赖本仓库是否登记核心插件"
```

## 变更概述
把 Notes 插件从本仓库移出。删除 `plugins/notes/` 整个目录，`core-plugins.json` 去掉 `notes`（两者必须同时改，否则 `plugins:build-core` 报目录与清单不一致），`package.json` 去掉 `plugins:release-community`。宿主侧保留联调所需的四样东西：`scripts/check-community-plugin.ts` 不动；`tests/notes-build.ts` 改为从外部插件仓库读取构建输入（环境变量 `LEARNHARNESS_NOTES_PLUGIN_DIR`，缺省同级目录 `../learnharness-note-plugin`，找不到则跳过），`tests/notes-plugin.test.ts`、`tests/notes-plugin-ui.test.tsx`、`tests/notes-community-release.test.ts` 改用它定位插件。这四样加起来仍然回答同一个问题：插件仓库产出的包，能不能被当前版本的宿主加载、校验并经 Browse 装上。

规格随之收窄。需求文档里 S01、S02 的痛点、场景与验收条件标记为已迁出并指向插件仓库；两份功能规格整篇替换为迁出说明；两份测试用例保留全部用例 ID，定位改为联调回归，涉及插件路径、一键命令与核心登记的用例行按新布局改写。五份规格的迁移时副本由本提案的实施步骤复制到插件仓库的 `docs/specs/`（属插件仓库的提交，不在本仓库的 delta 之内）。为了让插件包内的 18 个用例 ID 继续上报到本仓库的结果文件，插件仓库的上报器同时支持由调用方用环境变量指定 OpenLogos 项目根。
