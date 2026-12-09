# 变更提案：publish-notes-community

> module: core | created: 2026-12-09

## 变更原因
分发决策已由 operator 裁决（`agent-collab/GOAL.md` 第 9、10、11 条）：notes 插件保留核心登记（`core-plugins.json` 的 `notes` 不变），同时走**社区插件市场**发布，目标仓库 `dorname/learnharness-note-plugin`。仓库现状缺口（均已复现）：

1. **没有发布打包机制**：`plugins/notes/scripts/build.mjs` 只产出 `plugins/notes/dist/` 目录；仓库没有任何机制产出可上传 Release 的 ZIP、listing 片段与 sha256，依赖里也没有 zip 库。
2. **直接压包不可用**：源 `manifest.json` 的 `id` 为 `notes`，而 `core-plugins.json` 已登记同名核心插件——listing 若带 `id: notes`，会被 `parseCommunityFeed(data, coreIds)` 以「保留 ID」拒绝，整个 feed 抛错，应用内 Browse 返回 503（已用仓库外脚本实证）。
3. **宿主校验是严格子集**：`readCommunityPluginZip` 只接受单卷、无 extra/comment、无目录条目、无加密/ZIP64、成员名受限、数据区连续的 ZIP；下载安装链还要比对 sha256、manifest 与 release 逐字段一致（`src/server/community-plugin-catalog.ts` 的 `build()`）。手工压包（deflate、data descriptor、extra field、目录条目、mtime）极易踩线，且每次发版重复操作、无任何验证手段。
4. **listing 字段手工抄写不可验证**：`tag` 须等于 `version` 或 `v` 前缀形式、`publishedAt` 须为秒级 UTC、`asset` 命名受限、`sha256` 须与上传文件逐位一致。

附带缺陷（上一提案 add-notes-plugin 遗留，如实披露）：`.github/workflows/ci.yml` 没有任何构建步骤，而 `tests/notes-plugin.test.ts` 直接复制 `plugins/notes/dist`——干净检出下 ST-S01-06 以 `ENOENT … plugins/notes/dist` 失败（Node 26 干净环境实证，日志 `/tmp/malp-arch-smoke/ci-dist-missing.log`），push 后 CI 会红。本提案一并修复。

## 最小实现论证

> S35/S09：本段**不进 canonical 必填章节**——缺段、未填、占位残留三者均不触发任何检查。
> 它是自律提示，作用在设计发生**之前**；事后的规模信号由 change-lint 的观测 warning 承担。

- 先检索既有机制：
  1. **插件构建脚本**（`plugins/notes/scripts/build.mjs`）：产出 `dist/` 并自证安全树（禁 `data`、`node_modules`、`src`、`tests`、`.ts`、`package.json`、密钥文件）——**复用**为打包的唯一输入，不重复实现安全树检查；但它不产 ZIP、不处理社区 ID，不够用；
  2. **本地安装器**（`scripts/install-plugin-local.mjs`）：把构建产物复制进 `<plugins-dir>/<id>/dist/`，解决的是本地开发安装；按源 manifest 的 `notes` 安装会与核心保留 ID 冲突被跳过，也不产出可上传的 ZIP 与 listing——不满足；
  3. **宿主社区校验链**（`src/server/community-plugin-zip.ts` 的 `readCommunityPluginZip`、`src/core/plugins.ts` 的 `parsePluginManifest`、`src/core/community-catalog.ts` 的 `parseCommunityFeed`）：是**消费侧**裁决器，只在下载安装时判定，不生产合规包——**复用**为合规自检的判据来源（不另写一份判据）；
  4. **`scripts/sync-community-catalog.ts` / `scripts/verify-release.ts`**：前者校验官网 feed 与同步契约，后者是桌面应用 Release 门禁，均不针对单个社区插件包——不满足；
  5. **应用发布 workflow**（`.github/workflows/`）：面向 electron-builder 产物，不涉及社区 ZIP——不满足。
- 为什么不能更小：
  - 只手工压一次 ZIP 不写脚本：必须改写 manifest 的 `id`（否则 Browse 整体 503），且 sha256 与 listing 字段手工抄写无法验证、每次发版重复易错；
  - 只打包不自检：合规判据数十条，自检直接调用宿主真实解析器，是「发布前知道能不能装」的唯一自动化手段；
  - 不写测试：打包器是自写的二进制格式写入器，没有宿主解析器与安装链回归就是裸奔。
- 本提案主动砍掉的：
  - 自动建仓 / 自动上传 Release / 自动提交官网 listing → operator 自留（外部账号操作，GOAL.md 第 9、10 条）；
  - 通用多插件发布框架、CI 自动发版 workflow → 单插件单仓库，YAGNI；
  - 压缩（deflate）→ 用 stored（不压缩）换跨平台字节级可复现，体量远低于限额；
  - README 截图与多语言 README → 零图片规避应用内图片约束，英文单语；
  - 修改 `plugins/notes/manifest.json`、`plugins/notes/src/**`、`core-plugins.json` 或宿主运行时 `src/**` → D2 裁决「源码零改动」明令禁止；
  - 并存时自动隐藏/去重核心版与社区版入口 → 宿主行为不改，只在发布材料中说明二选一。

## 变更类型
需求级（新增发布能力对应的需求场景 S02「笔记插件社区发布」及其验收条件，需同步新增功能规格与 UT/ST 测试用例；不新增 API / DB / 编排测试——模块 `skip_phases` 含 api、database、scenario）

判断依据：本变更交付的是一条此前不存在的用户可感知能力「把 notes 插件产出为可上架社区市场的发布材料」，需新增场景与验收条件来定义「发布成功」的判据，而非对既有 S01 场景的实现细节做调整。

## 变更范围
- 影响的需求文档：MODIFY `logos/resources/prd/1-product-requirements/core-01-requirements.md`（新增痛点 P02、场景总览 S02 行、「S02: 笔记插件社区发布」场景详述与 S02-AC-01 ~ S02-AC-08 验收条件；S01 既有内容逐字守恒）
- 影响的功能规格：CREATE `logos/resources/prd/2-product-design/1-feature-specs/core-S02-notes-community-release.md`（打包脚本、合规自检、发布材料与并存语义的功能规格）
- 影响的业务场景：S02「笔记插件社区发布」（新增；取号依据：已落盘最大场景号为 S01，故取 S02——`openlogos status` 的 `next_scenario_id: 1` 只扫描场景文档目录，而本模块跳过 scenario 阶段，该值不可采信；S01 绝不复用）
- 影响的 API：无（开发侧脚本，不新增 HTTP API；插件 RPC 通道与工具契约不变）
- 影响的 DB 表：无（无数据库）
- 影响的编排测试：无（`skip_phases` 含 scenario）
- 影响的测试用例：CREATE `logos/resources/test/core-S02-test-cases.md`（UT-S02-01 ~ UT-S02-12 / ST-S02-01 ~ ST-S02-05）
- 影响的代码：新增 `plugins/notes/scripts/package-community.mjs`、`plugins/notes/community-release.json`、`plugins/notes/community-README.md`、`plugins/notes/RELEASE.md`、根 `scripts/check-community-plugin.ts`、根 `tests/notes-community-release.test.ts`、根 `tests/notes-build.ts`（测试共享的新鲜构建辅助）；修改根 `package.json`（`scripts` 新增 1 条 `plugins:release-community`）、`plugins/notes/tests/reporter.cjs`（`scenario` 字段改由用例 ID 推导，S01 行为不变）、`tests/notes-plugin.test.ts`（改用 `tests/notes-build.ts` 取得新鲜构建产物，不再直接读取工作区 `plugins/notes/dist`）；merge 时登记 `logos/logos-project.yaml` 的 `resource_index`。**不改**：`plugins/notes/src/**`、`plugins/notes/manifest.json`、`plugins/notes/scripts/build.mjs`、`plugins/notes/package.json`、`core-plugins.json`、宿主运行时 `src/**`

## 部署影响
- 是否需要部署：否
- 部署原因：本提案只产出开发侧脚本与发布材料（ZIP、listing 片段、README、发布清单文档），不改变应用运行时行为；实际建仓、上传 Release 与官网 listing 由 operator 以外部账号手工执行，不属于部署对象；仓库无 `logos/environments.yaml` 变更
- 影响环境：无
- 是否涉及数据迁移：否（不触及任何运行时数据）
- 是否需要回滚预案：否（未发布的材料可随时重新生成；脚本与文档改动随 git 回退即可）
- 是否需要 smoke：否（无部署对象即无 smoke 对象）

## UI/UX 变更声明

```yaml
ui_impact: false            # 判定依据：模块 product_type 为 desktop（GUI 项目），但本次不触及界面——无视图/组件/样式改动，包内 main.js 与 styles.css 逐字节同源 plugins/notes/dist，不产出 ui-ux-pro-max 原型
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
    reason: "不触及任何运行时数据：打包只读取 plugins/notes/dist，产物写入被 .gitignore 的 build/ 规则忽略的 plugins/notes/build/community/；社区版安装后的数据目录由宿主按插件 ID 独立分配，与核心 notes 数据互不可见，无迁移"
  compatibility:
    status: none
    reason: "包内 manifest 仅 id 由 notes 改写为 notes-community，apiVersion/minAppVersion/入口文件与源 manifest 逐字段一致；源码、core-plugins.json 登记与宿主运行时零改动，核心分发路径（路径 A）不受影响"
  security_privacy:
    status: none
    reason: "打包输入由 build.mjs 的安全树自证约束（不含 data、密钥文件、源码与 package.json），打包器遇到 data 段、符号链接、非 assets 子目录即中止；合规自检调用宿主真实解析器复核，发布包不携带任何本地数据或凭证"
  public_release:
    status: none
    reason: "本提案不执行公开发布——建仓、上传 Release、官网 listing 均为 operator 自留的外部账号操作（GOAL.md 第 9、10 条）；提案只产出可复现、可自检的发布材料与 runbook"
  external_commitment:
    status: none
    reason: "无新外部服务依赖；发布依赖的 GitHub Release 与官网 feed 是宿主社区插件体系的既有通道，本提案不新增承诺"
decisions:
  - id: C01
    category: product
    source: user
    choice: "notes 插件走社区插件市场（路径 B）发布；AI/团队负责打包脚本、合规自检、发布 README 与发布清单文档，operator 自留建仓、上传 Release、官网提交 listing"
    reason: "operator 分发决策（GOAL.md 第 9 条）；core-plugins.json 登记照常保留，两条路径不冲突"
  - id: C02
    category: compatibility
    source: user
    choice: "社区发布版采用独立 ID notes-community，仅在打包时重写包内 manifest 的 id 字段，源码零改动；core-plugins.json 登记保持 notes"
    reason: "operator 裁决 D2（GOAL.md 第 11 条）——源 ID 与核心保留 ID 同名会使整个社区 feed 被拒绝"
  - id: C03
    category: product
    source: user
    choice: "发布目标仓库为 dorname/learnharness-note-plugin（listing 的 repository 字段取同名值）"
    reason: "operator 决策（GOAL.md 第 10 条）"
unresolved: []
defaults:
  - "ZIP 条目采用 stored（不压缩）而非 deflate：换取跨平台、与 mtime 无关的字节级可复现；产物约 100 KB，远低于 16 MiB 限额"
  - "ZIP 与生成的发布清单不入库（输出到 plugins/notes/build/community/，已被 .gitignore 的 build/ 规则覆盖）：入库的只有可复现生成它们所需的全部输入（源码、构建脚本、发布配置 community-release.json）；防漂移不靠入库的校验和，而靠测试断言「同输入连续打包字节一致」与「宿主校验链通过」"
  - "合规自检入口放根 scripts/check-community-plugin.ts 并以 tsx 运行：需要 import 宿主 TypeScript 解析器，与既有 scripts/sync-community-catalog.ts 同类；入参为发布清单路径，对任意社区插件通用"
  - "发布 README 为英文且不含图片：与插件既有 README、应用界面语言一致；零图片规避应用内 README 图片的格式/数量/体积约束"
  - "listing 的 tag 取 v 前缀形式（v0.1.0）、asset 取 notes-community-<版本>.zip、publishedAt 取生成时刻的秒级 UTC：均满足宿主校验；发布当天需重新生成以保证 publishedAt 如实"
  - "纳入修复上一提案遗留缺陷（干净检出下 tests/notes-plugin.test.ts 因缺 dist 失败）：不修则 push 后 CI 必红，属本提案发布链路「干净检出可发布」的同源问题。修法取「测试经共享辅助 tests/notes-build.ts 在系统临时目录对构建输入做新鲜构建」而非「缺 dist 时就地构建」：多个测试文件并发时互不干扰，也不会被工作区陈旧产物掩盖源码变更"
  - "版本号取 plugins/notes/manifest.json 的 version，发版时源 manifest 与 plugins/notes/package.json 两处同步修改，打包不另设版本来源"
```

## 变更概述
新增 notes 插件的**社区发布流水线**（开发侧，一次性命令 `npm run plugins:release-community`）：`plugins/notes/scripts/package-community.mjs` 以 `plugins/notes/dist` 为唯一输入，用纯 Node 内置能力写出宿主严格子集内的 ZIP（stored、单卷、固定时间戳、成员按文件名码点升序），仅把包内 `manifest.json` 的 `id` 改写为 `notes-community`，同时产出 listing 片段与发布清单（含 sha256 与逐文件摘要）；根 `scripts/check-community-plugin.ts` 调用宿主真实解析器（`readCommunityPluginZip` / `parsePluginManifest` / `parseCommunityFeed`）并复刻下载安装链的 release↔manifest 比对，任何一项不合规即非零退出并指明原因。源码 manifest、`core-plugins.json` 与宿主运行时零改动。

发布材料：`plugins/notes/community-release.json`（发布配置：ID、仓库、作者、asset 命名）、`plugins/notes/community-README.md`（英文、零图片，作为目标仓库根 README，须通过应用内 README 渲染约束）、`plugins/notes/RELEASE.md`（中文发布清单：operator 可照做的建仓 → Release → listing 步骤、版本号同步检查、回滚、AGPL-3.0-only 源码提供方式）。同时修复上一提案遗留的 CI 缺陷：依赖构建产物的根测试改经共享辅助 `tests/notes-build.ts` 取得新鲜构建，不再直接读取工作区的 `plugins/notes/dist`。

测试：新增根 `tests/notes-community-release.test.ts`（UT-S02-01 ~ 12、ST-S02-01 ~ 05），覆盖打包结构与确定性、宿主校验链、经真实 `createCommunityPluginCatalog` + fake fetch 的 Browse → 安装 → 启用端到端、与核心 notes 并存时的工具重名降级（`save_note` 归排序在前的 `notes`，社区版 agent 贡献被跳过并在插件管理显示警告，视图与动作各自可用）、不合规包被拒、干净检出下从零构建发布；`plugins/notes/tests/reporter.cjs` 的 `scenario` 字段改由用例 ID 推导。边界：不建仓、不上传、不提交 listing（operator 自留）；不做自动发版、不压缩、不做多插件发布框架。
