## MODIFIED — S02 笔记插件社区发布（notes-community）功能规格

> 模块：core ｜ 场景：S02 ｜ 需求追溯：插件仓库 `docs/specs/requirements.md`（S02-AC-01 ~ S02-AC-08，迁移时副本）｜ 状态：流水线与发布材料已迁出本仓库（变更 extract-notes-plugin，2026-12-11），本仓库只保留合规自检与联调回归。
> 交付形态：本仓库侧是开发侧脚本与测试，不改变应用运行时行为。打包器、发布配置与发布材料在插件仓库 [dorname/learnharness-note-plugin](https://github.com/dorname/learnharness-note-plugin)。

### 一、功能定位与边界

本场景在本仓库的部分收窄为**联调**：用宿主的真实校验链验收插件仓库产出的社区发布包，并保证宿主升级后这一点仍成立。社区版插件 ID 仍为 `notes-community`，与源 manifest 的 `notes` 只差打包时改写的 `id` 一个字段。

| 留在本仓库的能力 | 载体 | 需求追溯 |
| --- | --- | --- |
| 合规自检 | 根 `scripts/check-community-plugin.ts`（不改） | S02-AC-02、S02-AC-05 |
| 测试链路新鲜构建 | `tests/notes-build.ts`（改为读取插件仓库） | S02-AC-08 |
| 联调回归 | `tests/notes-community-release.test.ts`（改为读取插件仓库） | S02-AC-01 ~ S02-AC-08 |

随插件迁出的能力（打包器、发布配置、发布 README、发布清单文档、一键命令）以插件仓库为准，迁出时的规格副本在插件仓库 `docs/specs/feature-community-release.md`。

**设计原则——判据单一来源**：社区包合不合规，只由宿主既有解析器（`src/server/community-plugin-zip.ts` 的 `readCommunityPluginZip`、`src/core/plugins.ts` 的 `parsePluginManifest`、`src/core/community-catalog.ts` 的 `parseCommunityFeed`）裁决。打包器（在插件仓库）只负责「按固定规则写出字节」，自检（在本仓库）负责「用宿主代码验收字节」，两者都不得另抄一份宿主判据。

边界：

- 建仓、上传 Release 与社区目录收录申请是 operator 以外部账号执行的动作（v0.1.0 已于 2026-12-11 发布，收录申请为 amosblomqvist/learnharness#1309），不属于本仓库；
- 生成物（ZIP 与 `release-manifest.json`）不入库；
- 不做自动发版 workflow、不做多插件通用发布框架。

### 二、目录结构与一键命令

两个仓库的分工：

```text
dorname/learnharness-note-plugin（插件仓库）
  community-release.json          # 发布配置（入库，手写）
  README.md                       # 发布 README（入库，英文）
  RELEASE.md                      # 发布清单文档（入库，中文）
  scripts/package-community.mjs   # 打包器（入库；仅用 Node 内置模块，无第三方依赖）
  docs/specs/                     # 迁移时的规格副本（入库）
  build/community/                # 生成物（不入库）
learnharness（本仓库）
  scripts/check-community-plugin.ts # 合规自检（入库；根目录，对任意社区插件通用；以 tsx 运行）
  tests/notes-build.ts              # 测试共享的辅助：定位插件仓库、新鲜构建、运行插件包内用例（入库）
  tests/notes-community-release.test.ts
```

一键命令在插件仓库：`npm run release` 以 `&&` 串联构建与打包两段，任一段非零退出即整体失败。合规自检不在其中，回到本仓库执行（§五）。打包器可带参数 `--dist <dir>`（默认插件仓库的 `dist`）与 `--out <dir>`（默认插件仓库的 `build/community`），供测试指向系统临时目录；默认路径以脚本所在的插件目录为基准解析，不依赖进程工作目录；显式传入的相对路径以进程工作目录为基准。

本仓库定位插件仓库的规则（`tests/notes-build.ts` 据此导出 `notesPluginRoot`）：先取环境变量 `LEARNHARNESS_NOTES_PLUGIN_DIR`（绝对路径），否则取本仓库的同级目录 `../learnharness-note-plugin`；候选目录必须同时含 `manifest.json` 与 `scripts/build.mjs` 才算数。都找不到时依赖插件仓库的测试整组跳过并打印原因——fork 的 CI 没有插件检出，不能因此失败；`openlogos verify` 需在设了该变量或有同级检出的环境下运行。

### 三、发布配置 community-release.json

发布配置随插件迁出，位于插件仓库根的 `community-release.json`，内容与约束不变：

```json
{
  "id": "notes-community",
  "repository": "dorname/learnharness-note-plugin",
  "author": "dorname",
  "tagPrefix": "v"
}
```

| 字段 | 含义 | 约束 |
| --- | --- | --- |
| `id` | 社区版插件 ID，写入包内 manifest 与 listing | 不得与 `core-plugins.json` 任何登记相同（合法性由自检以宿主解析器裁决）。`notes` 已不在登记之列，`notes-community` 与它不冲突 |
| `repository` | listing 的 `repository` 字段（`owner/repo`），也是发布 README 与 Release 所在仓库 | 由自检以宿主 `REPOSITORY_PATTERN` 裁决 |
| `author` | listing 的 `author` 字段 | 非空 |
| `tagPrefix` | Release tag 前缀，tag = `tagPrefix` + version | 宿主要求 tag 等于 version 或 `v` + version，故只允许空串或 `v` |

listing 的 `name`、`description` 取包内 manifest 的同名字段；`version`、`apiVersion`、`minAppVersion` 取包内 manifest——不另设来源，避免包内与 listing 两处维护。打包器启动时只做结构校验（四个字段均为字符串、`id` 与 `repository` 非空、`tagPrefix` 取值合法），不合法即非零退出。

打包器本身已迁出到插件仓库的 `scripts/package-community.mjs`，契约不变（迁出时的规格副本在插件仓库 `docs/specs/feature-community-release.md` 的 §四）。本仓库的联调回归继续按原契约验收它的产出（UT-S02-01 ~ UT-S02-04、UT-S02-07、UT-S02-08、ST-S02-01、ST-S02-05）。

### 五、合规自检 check-community-plugin.ts

#### 5.1 用法

```sh
npx tsx scripts/check-community-plugin.ts <release-manifest.json> [--app-version 0.8.0]
```

- 在本仓库根目录以 `tsx` 运行（需要 `import` 宿主 TypeScript 解析器，与既有 `scripts/sync-community-catalog.ts` 同类）；清单路径可以指向任何位置，典型用法是指向插件仓库的 `build/community/release-manifest.json`；
- `--app-version` 缺省取根 `package.json` 的 `version`（即插件将面对的最低宿主基线）；
- 保留 ID 集合取自 `core-plugins.json`；
- 与打包器一样提供可 `import` 的导出：`checkCommunityRelease({ manifestPath, appVersion, coreIds })` 同步返回 `{ ok, checks: [{ name, ok, detail }], failures: string[] }`；仅在作为主模块执行时才解析参数并设置退出码。

#### 5.2 检查项（按序执行、全部执行后统一报告）

| 序 | 检查项 | 判据 |
| --- | --- | --- |
| 1 | 清单结构 | JSON 可解析；`schemaVersion === 1`；`id`、`version`、`zip`、`sha256`、`bytes`、`sourceManifest`、`files`、`listing` 齐全且类型正确 |
| 2 | ZIP 文件 | 按 `zip` 相对清单目录定位文件，存在且字节数等于 `bytes`、不超过 `COMMUNITY_ZIP_LIMIT` |
| 3 | 校验和 | ZIP 全文 sha256 等于 `sha256`，且等于 `listing.releases[0].sha256` |
| 4 | listing 合法性 | `parseCommunityFeed({ schemaVersion: 1, plugins: [listing] }, coreIds)` 不抛错——覆盖字段限额、`tag` / `asset` / `publishedAt` 格式，以及**与核心保留 ID 冲突** |
| 5 | ZIP 结构 | `readCommunityPluginZip(zip, id)` 不抛错；返回的成员名集合等于 `files` 的名称集合；每个成员的字节数与内容 sha256 与 `files` 对应项一致 |
| 6 | 包内 manifest | `manifest.json` 不超过 32 KiB；`parsePluginManifest(JSON.parse(原文), id, appVersion)` 不抛错 |
| 7 | manifest 与 release 一致 | 包内 manifest 的 `version`、`apiVersion`、`minAppVersion` 与 `listing.releases[0]` 逐字段相等（复刻宿主下载安装链 `build()` 的比对）；`name`、`description` 亦相等 |
| 8 | 入口文件 | manifest 的 `main` / `backend` / `styles` 各自存在于包内且非空 |
| 9 | 仅 id 被改写 | 读取 `sourceManifest` 指向的源 manifest，与包内 manifest 比较：除 `id` 外逐字段相等 |
| 10 | 尺寸上限 | 成员数不超过 768、单文件不超过 16 MiB、累计不超过 48 MiB（读取器已强制，此处对清单数值复核） |

#### 5.3 输出与退出码

- 标准输出逐项打印 `PASS` / `FAIL` 与检查名；失败项附「期望 / 实际」或解析器原始错误文案；
- 末尾打印一段可直接复制的摘要：asset 文件名、tag、sha256、listing JSON；
- 退出码：`0` 全部通过；`1` 存在失败项；`2` 用法错误或文件无法读取。

### 六、与核心 notes 并存语义

本仓库的构建不再内置核心版 `notes`（`core-plugins.json` 已去掉该登记），「核心版与社区版二选一」不再是产品约定，发布 README 也不再要求使用者二选一。

宿主对两个插件的同名工具的处理没有变化，仍是宿主既有行为：宿主按 ID 区分插件，`agentContributions` 按插件 ID 排序处理、工具名跨包累计去重，排序在前的插件得到 `save_note`，另一个插件当轮的 instructions 与 tools **整体跳过**，其 `info.error` 写入 `Agent contributions (<agent>): Plugin tool name collision: save_note` 并显示在插件管理中，插件本身保持 active。

联调回归 ST-S02-03 用夹具模拟「核心 `notes` 与 `notes-community` 同时启用」，继续作为这段宿主行为的回归保留；它不依赖本仓库是否登记核心插件。

### 八、测试链路新鲜构建（tests/notes-build.ts）

- 导出 `notesPluginRoot`（插件仓库根目录；找不到时为 `null`）与 `notesPluginUnavailable`（找不到的原因；可用时为 `null`），定位规则见 §二。
- 导出 `buildNotesDist(): string`：在系统临时目录复制**插件仓库**的构建输入（`src/`、`scripts/build.mjs`、`manifest.json`），以子进程运行 `node scripts/build.mjs`，返回**全新构建**的 `dist` 目录路径；临时目录在进程退出时清理。插件仓库不可用时调用即抛错并写明原因。
- 导出 `runNotesPluginTests(): string`：在系统临时目录的插件副本（构建输入加 `tests/`）里以子进程运行插件包内的用例，返回 TAP 输出。子进程环境带 `OPENLOGOS_PROJECT_ROOT=<本仓库根目录>`（插件的上报器据此把用例结果写进本仓库的结果文件）与指向本仓库 `node_modules` 的 `NODE_PATH`（插件副本里没有依赖，界面测试用的 `linkedom` 由本仓库提供）。
- 导出 `reported`：插件仓库可用时就是插件自带的上报器；不可用时把每个用例登记为跳过并写明原因。加载前把 `OPENLOGOS_PROJECT_ROOT` 设为本仓库根目录——插件的 reporter 靠这个变量认出结果文件的归属项目，从本仓库的测试进程加载它时不指定就会静默不落盘。
- 依赖构建产物的根测试（`tests/notes-plugin.test.ts` 的 ST-S01-06 与本场景的测试）一律调用 `buildNotesDist()` 取得 dist，**不读取插件仓库的 `dist`**；本仓库的测试不向插件仓库写入任何文件。
- 取「临时目录新鲜构建」而非「就地构建」的理由：`tsx --test` 并发运行多个测试文件，就地构建会互相删写同一个目录；残留的陈旧产物还会掩盖源码变更（S02-AC-08）。

### 九、测试策略

- 用例全部位于根 `tests/notes-community-release.test.ts`，用例清单见 `logos/resources/test/core-S02-test-cases.md`；每条用例 ID 独占一个 `reported(...)` 上报，不得跨测试重复上报。
- 插件仓库不可用时用例整组跳过，这些用例 ID 因此没有执行结果，`openlogos verify` 不会通过。
- 数据只写系统临时目录；全程禁止真实网络——安装链用例复用 `tests/community-plugin-catalog.test.ts` 的夹具模式：真实 `createPluginHost` + 真实 `createCommunityPluginCatalog`，注入 fake fetch，按 URL 分流返回 feed、Release 资产（本流水线产出的真实 ZIP 字节）与 pinned README。
- 端到端用例通过子进程运行打包器（插件仓库的命令行入口）与自检（本仓库的命令行入口），以验证真实退出码；纯函数级断言直接调用两个脚本的导出。

## REMOVED-ITEMS — S02 笔记插件社区发布（notes-community）功能规格

- 4.1 — 打包器的输入约定随流水线迁出到插件仓库，迁出时的副本在插件仓库 docs/specs/feature-community-release.md
- 4.2 — 打包器的成员收集与排序随流水线迁出，迁出时的副本在插件仓库 docs/specs/feature-community-release.md
- 4.3 — 打包器的中止条件随流水线迁出，迁出时的副本在插件仓库 docs/specs/feature-community-release.md
- 4.4 — ZIP 写入契约随流水线迁出，迁出时的副本在插件仓库 docs/specs/feature-community-release.md
- 4.5 — 包内 manifest 改写规则随流水线迁出，迁出时的副本在插件仓库 docs/specs/feature-community-release.md
- 4.6 — 产物与发布清单的格式随流水线迁出，迁出时的副本在插件仓库 docs/specs/feature-community-release.md
- 7.1 — 发布 README 的要求随插件迁出，现行内容在插件仓库 README.md，迁出时的副本在插件仓库 docs/specs/feature-community-release.md
- 7.2 — 发布清单文档的章节要求随插件迁出并在插件仓库按独立仓库流程重写，迁出时的副本在插件仓库 docs/specs/feature-community-release.md
