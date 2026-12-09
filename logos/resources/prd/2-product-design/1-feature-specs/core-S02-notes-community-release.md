## S02 笔记插件社区发布（notes-community）功能规格

> 模块：core ｜ 场景：S02 笔记插件社区发布 ｜ 需求追溯：`core-01-requirements.md` S02-AC-01 ~ S02-AC-08
> 交付形态：开发侧脚本与发布材料。不改变应用运行时行为；不改 `plugins/notes/src/**`、`plugins/notes/manifest.json`、`plugins/notes/scripts/build.mjs`、`plugins/notes/package.json` 与 `core-plugins.json`。

### 一、功能定位与边界

本场景交付一条**社区发布流水线**：把 `notes` 插件的构建产物变成一份可上架社区插件市场、且经宿主真实校验链验证过的发布材料。社区版插件 ID 为 `notes-community`——它与核心登记的 `notes` 是两个独立插件，仅在打包时改写包内 `manifest.json` 的 `id`（operator 裁决 D2）。

| 能力 | 载体 | 需求追溯 |
| --- | --- | --- |
| 一键发布命令 | 根 `package.json` 的 `plugins:release-community`（构建 → 打包 → 自检） | S02-AC-01 |
| 打包器 | `plugins/notes/scripts/package-community.mjs` | S02-AC-01、S02-AC-03 |
| 合规自检 | 根 `scripts/check-community-plugin.ts` | S02-AC-02、S02-AC-05 |
| 发布配置 | `plugins/notes/community-release.json` | S02-AC-01、S02-AC-07 |
| 发布 README | `plugins/notes/community-README.md` | S02-AC-07 |
| 发布清单文档 | `plugins/notes/RELEASE.md` | S02-AC-07 |
| 测试链路新鲜构建 | `tests/notes-build.ts` | S02-AC-08 |

**设计原则——判据单一来源**：社区包合不合规，只由宿主既有解析器（`src/server/community-plugin-zip.ts` 的 `readCommunityPluginZip`、`src/core/plugins.ts` 的 `parsePluginManifest`、`src/core/community-catalog.ts` 的 `parseCommunityFeed`）裁决。打包器只负责「按固定规则写出字节」，自检负责「用宿主代码验收字节」，两者都不得另抄一份宿主判据。

边界：

- 不建仓、不上传 Release、不提交官网 listing——均为 operator 以外部账号手工执行（见 §七发布清单文档）；
- 生成物（ZIP 与 `release-manifest.json`）不入库；入库的只是可复现生成它们所需的全部输入；
- 不做自动发版 workflow、不做多插件通用发布框架、不压缩（见 §4.4）。

### 二、目录结构与一键命令

```text
plugins/notes/
  community-release.json          # 发布配置（入库，手写）
  community-README.md             # 发布 README（入库，英文）
  RELEASE.md                      # 发布清单文档（入库，中文）
  scripts/package-community.mjs   # 打包器（入库；仅用 Node 内置模块，无第三方依赖）
  build/community/                # 生成物（不入库：被根 .gitignore 的 build/ 规则覆盖）
    notes-community-<version>.zip
    release-manifest.json
scripts/check-community-plugin.ts # 合规自检（入库；根目录，对任意社区插件通用；以 tsx 运行）
tests/notes-build.ts              # 测试共享的新鲜构建辅助（入库）
tests/notes-community-release.test.ts
```

一键命令写入根 `package.json` 的 `scripts`：

```json
"plugins:release-community": "npm --prefix plugins/notes run build && node plugins/notes/scripts/package-community.mjs && tsx scripts/check-community-plugin.ts plugins/notes/build/community/release-manifest.json"
```

三段以 `&&` 串联，任一段非零退出即整体失败。打包器可带参数 `--dist <dir>`（默认 `plugins/notes/dist`）与 `--out <dir>`（默认 `plugins/notes/build/community`），供测试指向系统临时目录；不带参数时的行为即一键命令所用行为。默认路径以脚本所在的插件目录为基准解析（与 `build.mjs` 同法，不依赖进程工作目录）；显式传入的相对路径以进程工作目录为基准。

### 三、发布配置 community-release.json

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
| `id` | 社区版插件 ID，写入包内 manifest 与 listing | 不得与 `core-plugins.json` 任何登记相同（合法性由自检以宿主解析器裁决） |
| `repository` | listing 的 `repository` 字段（`owner/repo`），也是发布 README 与 Release 所在仓库 | 由自检以宿主 `REPOSITORY_PATTERN` 裁决 |
| `author` | listing 的 `author` 字段 | 非空 |
| `tagPrefix` | Release tag 前缀，tag = `tagPrefix` + version | 宿主要求 tag 等于 version 或 `v` + version，故只允许空串或 `v` |

listing 的 `name`、`description` 取包内 manifest 的同名字段；`version`、`apiVersion`、`minAppVersion` 取包内 manifest——不另设来源，避免包内与 listing 两处维护。打包器启动时只做结构校验（四个字段均为字符串、`id` 与 `repository` 非空、`tagPrefix` 取值合法），不合法即非零退出。

### 四、打包器 package-community.mjs

打包器同时提供两种用法：被 `import` 的导出函数（测试直接调用）与命令行入口（仅在作为主模块执行时运行）。核心导出 `packageCommunity({ dist, config })` 返回 `{ zip, manifest, listing, files }`，不写磁盘；命令行入口负责把结果落盘。

#### 4.1 输入

唯一输入是 `plugins/notes/dist/`（由 `build.mjs` 产出并已自证安全树）与发布配置。打包器**不读取** `src/`、不自行构建；`dist` 缺失或为空即报错退出并提示先构建。

#### 4.2 成员收集与排序

- 收集 `dist` 根目录下的全部普通文件，以及 `assets/` 子树（若存在）下的全部普通文件；其余子目录一律不允许（见 §4.3）。
- 成员在 ZIP 中的顺序 = 按成员名（ZIP 内相对路径）的码点升序。当前产物即 `backend.cjs`、`main.js`、`manifest.json`、`store.cjs`、`styles.css`。
- 不写目录条目；built 文件一律置于 ZIP 根（不使用 `<id>/dist/` 前缀形态）。

#### 4.3 中止条件

以下任一情况打包器以非零退出码中止，且不留下半成品文件（先写临时文件、成功后再落最终文件名）：

1. `dist` 不存在或为空；
2. `dist/manifest.json` 缺失或不是合法 JSON 对象；
3. 出现符号链接（文件或目录）；
4. 出现 `assets/` 以外的子目录，或成员路径任一段为 `data`；
5. 出现 `build.mjs` safeTree 的禁止项：目录名 `data`、`core-plugin-data`、`node_modules`、`src`、`tests`、`.sdk`、`.git`；密钥文件（`.env*`、`auth.json*`、`*-credentials.json`）；`.ts` / `.tsx`；`package.json` / `package-lock.json`；
6. 单文件超过 16 MiB、累计超过 48 MiB 或包超过 16 MiB。

成员名的完整合法性（字符集、长度、Windows 保留名、大小写折叠冲突）不在此重复，由自检的 `readCommunityPluginZip` 裁决。中止时错误信息须指明违规路径或原因。

#### 4.4 ZIP 写入契约

输出必须是宿主 `readCommunityPluginZip` 所接受子集内的、**逐字节确定**的归档：

1. **成员数据区**：每个成员依次写入 local file header + 文件名 + 原始数据。local header 各字段固定：签名 `0x04034b50`；version needed `20`；general purpose flags `0`（无 data descriptor）；compression method `0`（stored，不压缩）；modification time `0x0000`、date `0x0021`（即 1980-01-01 00:00:00，与文件 mtime 无关）；crc32（`node:zlib` 的 `crc32`）；compressed size = uncompressed size；extra field 长度 `0`。
2. **central directory**：全部数据区之后，每成员一条记录，顺序同成员顺序。字段固定：签名 `0x02014b50`；version made by `0x0314`；version needed `20`；flags、method、时间日期同 local；crc 与两个 size 同 local；file name 长度同 local；extra field 与 file comment 长度均为 `0`；disk number start `0`；internal file attributes `0`；external file attributes `0o100644 << 16`（Unix 普通文件 `0644`）；relative offset of local header。
3. **EOCD**：末尾 22 字节。签名 `0x06054b50`；disk 号 `0`；central directory 起始 disk `0`；本 disk 条目数 = 总条目数 = 成员数；central directory 尺寸与偏移；comment 长度 `0`。
4. **连续性**：数据区自 offset `0` 起按成员顺序连续无缝排列；central 紧接最后一个数据区；EOCD 紧接 central；归档中不得有任何其它字节。
5. 文件名以 UTF-8 字节写入。

选择 stored 而非 deflate：当前产物约 100 KB，远低于限额；不压缩使产物与压缩器实现、版本、平台完全无关，是字节级可复现（S02-AC-03）的最直接保证。

#### 4.5 包内 manifest 改写

读取 `dist/manifest.json` 并解析为对象，**仅**把 `id` 替换为发布配置的 `id`，其余键、键顺序与值不变；序列化为 `JSON.stringify(manifest, null, 2) + "\n"`。源 `plugins/notes/manifest.json`、`core-plugins.json` 与 `plugins/notes/src/**` 不被读写改动（S02-AC-01、S02-AC-04）。

#### 4.6 产物与发布清单

命令行入口在输出目录写入两个文件（UTF-8、2 空格缩进、末尾换行）：

- `notes-community-<version>.zip`：version 取包内 manifest 的 `version`；
- `release-manifest.json`：

```json
{
  "schemaVersion": 1,
  "id": "notes-community",
  "version": "0.1.0",
  "generatedAt": "2026-12-09T08:30:00Z",
  "zip": "notes-community-0.1.0.zip",
  "bytes": 101913,
  "sha256": "<zip 的 sha256，64 位小写十六进制>",
  "sourceManifest": "../../manifest.json",
  "files": [
    { "name": "backend.cjs", "bytes": 12475, "sha256": "<成员内容的 sha256>" }
  ],
  "listing": {
    "id": "notes-community",
    "name": "Notes",
    "author": "dorname",
    "description": "Capture notes from a session, organize them in folders, and refine one with your configured model.",
    "repository": "dorname/learnharness-note-plugin",
    "releases": [
      {
        "version": "0.1.0",
        "apiVersion": 1,
        "minAppVersion": "0.8.0",
        "publishedAt": "2026-12-09T08:30:00Z",
        "tag": "v0.1.0",
        "asset": "notes-community-0.1.0.zip",
        "sha256": "<与顶层 sha256 相同>"
      }
    ]
  }
}
```

| 字段 | 规则 |
| --- | --- |
| `generatedAt`、`publishedAt` | 生成时刻，**秒级 UTC**（`toISOString()` 去掉毫秒，宿主要求 `publishedAt` 与 `toISOString().replace(".000Z","Z")` 逐字相等）。这是清单中唯一随时间变化的字段；它不进入 ZIP，故不影响 ZIP 可复现 |
| `zip`、`asset` | 均为 `notes-community-<version>.zip`（输出目录内的相对文件名） |
| `bytes` | ZIP 的字节数 |
| `sha256` | ZIP 全文的 sha256；`listing.releases[0].sha256` 与之相同 |
| `sourceManifest` | 构建输入 manifest 的路径，相对输出目录（`dist` 的上一级目录中的 `manifest.json`，即 `build.mjs` 复制进 `dist` 的那份源文件）；供自检核对「仅 id 被改写」 |
| `files` | 按成员顺序列出每个成员的名称、字节数与内容 sha256 |
| `listing` | 可直接并入官网 feed `plugins[]` 数组的**单个 listing 对象**：`version` / `apiVersion` / `minAppVersion` 取包内 manifest，`tag` = `tagPrefix` + version |

`listing` 不含可选的 `readme`（pinned README）字段——公开仓库尚不存在时无从给出提交 sha；是否补、如何补见 §七。

### 五、合规自检 check-community-plugin.ts

#### 5.1 用法

```sh
npx tsx scripts/check-community-plugin.ts <release-manifest.json> [--app-version 0.8.0]
```

- 以 `tsx` 运行（需要 `import` 宿主 TypeScript 解析器，与既有 `scripts/sync-community-catalog.ts` 同类）；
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

宿主按 ID 区分插件，`notes`（核心）与 `notes-community`（社区）是两个独立包，以下均为宿主既有行为，本规格不改宿主，只在发布材料中如实说明：

| 维度 | 并存时的行为 |
| --- | --- |
| 代码与数据 | 各自独立：核心版代码在应用 `core-plugins/notes/`、数据在 `<learning data>/core-plugin-data/notes/`；社区版代码在 `<learning data>/plugins/notes-community/dist/`、数据在同目录 `data/`。互不读写、互不可见；停用或卸载任一方不影响另一方 |
| 视图与动作 | 前端注册表按插件隔离，两插件的笔记库视图与「Save note」等捕获动作各自注册、各自可用（界面会出现两组同名入口） |
| 快捷键 | 两插件声明的默认组合相同；重复组合的归属由宿主 `resolvePluginShortcuts` 的冲突裁决决定，本规格不作承诺 |
| agent 工具 | 宿主 `agentContributions` 按插件 ID 排序处理、工具名跨包累计去重：`notes` 排在 `notes-community` 之前，`save_note` 归属核心版；社区版当轮的 instructions 与 tools **整体跳过**，其 `info.error` 写入 `Agent contributions (<agent>): Plugin tool name collision: save_note` 并显示在插件管理中，插件本身保持 active（S02-AC-06） |
| 仅启用其一 | 无任何冲突，`save_note` 与指令归属被启用的那个插件；若社区版此前因并存产生过警告，它在其后第一个无冲突轮次自动清除该警告（宿主既有行为） |

发布 README 必须明确建议：已内置核心 Notes 的发行版只用核心版；上游发行版只装社区版——二选一。

### 七、发布材料

#### 7.1 发布 README（community-README.md）

- 语言英文、**不含图片**（无 `![…]()` 与 `<img`）：应用内 README 渲染只放行 png / jpeg 且数量、体积受限，零图片即不受其约束；
- UTF-8 字节数不超过 `COMMUNITY_README_MARKDOWN_LIMIT`（128 KiB）；
- 必含段落：插件简介、环境要求（LearnHarness ≥ `minAppVersion`、需在 Settings 打开社区插件）、安装步骤（Browse → Notes → Install → Enable，以及「与核心 Notes 二选一」提示）、使用说明（笔记库视图、捕获动作、快捷键、让 agent 代记、AI 整理）、数据与隐私（本地存储位置；AI 整理使用用户已配置的模型）、源码与许可（`AGPL-3.0-only`，指向 `https://github.com/dorname/learnharness-note-plugin`）；
- 作为目标公开仓库的根 `README.md` 使用；文中的仓库地址必须与 `community-release.json` 的 `repository` 一致。

#### 7.2 发布清单文档（RELEASE.md）

中文 runbook，供 operator 照做；不得写入本机专属信息（如 SSH 别名），仓库一律以 `https://github.com/dorname/learnharness-note-plugin` 表述。必含章节：

1. **发布前检查**：版本号同步——`plugins/notes/manifest.json`、`plugins/notes/package.json`、`plugins/notes/package-lock.json` 三处 `version` 一致；`minAppVersion` 与目标宿主一致。
2. **生成发布材料**：一键命令；产物位置；自检全绿才可继续。
3. **准备公开仓库**：以 `community-README.md` 为根 README；**源码提供方式**——插件许可为 `AGPL-3.0-only`，分发构建产物必须同时提供对应源码：公开仓库须包含 `plugins/notes/src/`、构建与打包脚本、`manifest.json` 与 `LICENSE`（可随主仓库一并以源码形式公开）；具体布局由 operator 决定，本节列出最低要求。
4. **上传 Release**：tag 取清单的 `listing.releases[0].tag`；只上传 `notes-community-<version>.zip`；不得使用 GitHub 自动生成的源码归档；上传后用 `shasum -a 256` 复核资产与清单 `sha256` 一致。
5. **提交 listing**：提交 `release-manifest.json` 的 `listing` 对象，字段逐项解释；说明可选的 `readme: { commit, path }`（公开仓库推送后补 40 位提交 sha 与 `README.md` 路径即可启用 pinned README；不补则由官网快照提供）。
6. **发布后验证**：在应用内 Browse 走一遍安装、启用、创建笔记、AI 整理。
7. **回滚**：下架或删除 Release、把官网 listing 回退到上一版本；已安装用户的本地数据不受影响。
8. **自检失败对照表**：§5.2 各检查项失败时的常见原因与处置。

### 八、测试链路新鲜构建（tests/notes-build.ts）

- 导出 `buildNotesDist(): string`：在系统临时目录复制 `plugins/notes` 的构建输入（`src/`、`scripts/build.mjs`、`manifest.json`），以子进程运行 `node scripts/build.mjs`，返回**全新构建**的 `dist` 目录路径；临时目录在进程退出时清理。
- 依赖构建产物的根测试（`tests/notes-plugin.test.ts` 的 ST-S01-06 与本场景的新测试）一律调用它取得 dist，**不再读取工作区的 `plugins/notes/dist`**。
- 取「临时目录新鲜构建」而非「缺 dist 时就地构建」的理由：`tsx --test` 并发运行多个测试文件，就地构建会互相删写同一目录；工作区残留的陈旧产物还会掩盖源码变更。由此修复上一提案遗留的缺陷——干净检出下 `tests/notes-plugin.test.ts` 因缺 `plugins/notes/dist` 失败（S02-AC-08）。

### 九、测试策略

- 用例全部位于根 `tests/notes-community-release.test.ts`，用例清单见 `logos/resources/test/core-S02-test-cases.md`；每条用例 ID 独占一个 `reported(...)` 上报（复用 `plugins/notes/tests/reporter.cjs`），不得跨测试重复上报。
- `plugins/notes/tests/reporter.cjs` 的 `scenario` 字段改由用例 ID 推导（形如 `UT-S02-01` → `S02`），现有 S01 用例上报内容不变。
- 数据只写系统临时目录；全程禁止真实网络——安装链用例复用 `tests/community-plugin-catalog.test.ts` 的夹具模式：真实 `createPluginHost` + 真实 `createCommunityPluginCatalog`，注入 fake fetch，按 URL 分流返回 feed、Release 资产（本流水线产出的真实 ZIP 字节）与 pinned README。
- 端到端用例通过子进程运行打包器与自检的命令行入口，以验证真实退出码；纯函数级断言直接 `import` 两个脚本的导出。
