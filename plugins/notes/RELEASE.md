# Notes 社区版发布清单

本文是 `notes-community`（社区版 Notes）的发布 runbook，供 operator 逐步照做。
全程只需仓库根目录与目标公开仓库（下文列出其地址）；
建仓、上传 Release 与提交官网 listing 需要 operator 用自己的外部账号执行。

- 插件 ID：`notes-community`（与核心登记的 `notes` 是两个独立插件）
- 发布配置：`plugins/notes/community-release.json`
- 发布 README：`plugins/notes/community-README.md`（公开仓库的根 `README.md`）
- 目标公开仓库：[dorname/learnharness-note-plugin](https://github.com/dorname/learnharness-note-plugin)

## 发布前检查

1. **版本号三处一致**：`plugins/notes/manifest.json`、`plugins/notes/package.json`、
   `plugins/notes/package-lock.json` 的 `version` 必须是同一个值。三处任一不同，
   包内 manifest 与 listing 的版本就会对不上。
2. **宿主基线一致**：`plugins/notes/manifest.json` 的 `minAppVersion` 必须等于本次
   发布面向的 LearnHarness 最低版本；自检以根 `package.json` 的 `version` 作为
   `--app-version` 的缺省值，两者对不上会被「包内 manifest」一项拦下。
3. **发布配置正确**：`plugins/notes/community-release.json` 的 `id` 为
   `notes-community`（不得与核心登记的插件 ID 相同）、`repository` 为
   `dorname/learnharness-note-plugin`、`author` 填发布者、`tagPrefix` 只允许空串
   或 `v`。
4. **工作区干净**：先提交全部改动，再执行发布命令；工作区残留的未提交改动会让
   打包产物与仓库内容对不上。
5. **发布材料就位**：`plugins/notes/community-README.md` 与 `plugins/notes/RELEASE.md`
   均存在且非空；README 为英文、零图片，仓库地址与发布配置一致。

## 生成发布材料

在仓库根目录执行一键命令：

```sh
npm run plugins:release-community
```

它以 `&&` 串联三段，任一段非零退出即整体失败：

1. `npm --prefix plugins/notes run build` —— 构建插件产物；
2. `node plugins/notes/scripts/package-community.mjs` —— 打包并写出发布清单；
3. `tsx scripts/check-community-plugin.ts plugins/notes/build/community/release-manifest.json`
   —— 合规自检。

产物落在 `plugins/notes/build/community/`（生成物，不入库）：

- `notes-community-<version>.zip` —— 发布归档；
- `release-manifest.json` —— 发布清单，含 `listing` 对象、`sha256`、`bytes` 与
  `files` 明细。

**自检必须 10 项全部 PASS、退出码为 0**，才可继续下一步；有任何一项 FAIL 就按
文末的「自检失败对照」排查，不要带着失败项发布。打包器写出的归档逐字节确定：
同样的输入永远得到同样的字节与同样的 `sha256`，因此重跑一次即可核对。

## 准备公开仓库

1. **根 README**：把 `plugins/notes/community-README.md` 的内容作为公开仓库的根
   `README.md`（英文、零图片，渲染在应用内时不受图片数量与体积限制）。
2. **源码必须同时提供**：插件许可是 `AGPL-3.0-only`，分发构建产物就必须同时提供
   对应源码。公开仓库至少要包含：

   - `plugins/notes/src/`（插件源码）；
   - 构建与打包脚本（`plugins/notes/scripts/` 下的构建脚本与打包器）；
   - `plugins/notes/manifest.json`（源 manifest）；
   - `plugins/notes/community-release.json`（发布配置：打包器运行时固定读取这个文件，
     缺了会直接报文件不存在）；
   - `LICENSE`（`AGPL-3.0-only` 全文）。

   具体目录布局由 operator 决定，上面是最低要求。只要 `scripts/`、`src/`、
   `manifest.json` 与 `community-release.json` 保持在同一层（构建脚本与打包器都以
   `scripts/` 的上一级为插件根目录），公开仓库里就能直接用 `node` 运行构建与打包
   脚本：不需要 `package.json`，也不需要 `node_modules`——插件没有第三方运行时依赖。
3. **推送并记下提交 sha**：源码仓库推送完成后，记下这次提交的 40 位小写十六进制
   sha 与 `README.md` 路径，「提交 listing」一章的 `releases[].readme` 字段要用。

## 上传 Release

在公开仓库创建 Release：

- **tag**：取 `release-manifest.json` 里 `listing.releases[0].tag` 的值（即
  `tagPrefix` + 版本号），不要另起一个名字。
- **只上传一个资产**：只上传清单 `zip` 字段指明的那个文件
  （`notes-community-<version>.zip`）。打包器不会清理输出目录里的旧文件，若目录里
  还留着旧版本的 `notes-community-<旧版本>.zip`，**不要**一并上传。
- **不要使用自动生成的源码归档**作为 Release 资产：宿主按 `asset` 字段精确下载，
  源码归档不参与安装。
- **复核校验和**：上传后用 `shasum -a 256 notes-community-<version>.zip`（Linux 上亦可
  用 `sha256sum`）计算资产摘要，与清单里的 `sha256` 逐字比对，必须一致。

## 提交 listing

从 `release-manifest.json` 里取 `listing` 对象，向 learnharness.ai 官网提交该
listing 对象，具体提交方式以官网公布的方式为准。

`listing` 各字段的含义：

| 字段 | 含义 |
| --- | --- |
| `id` | 插件 ID，`notes-community`；不得与核心登记的插件 ID 相同 |
| `name` | 展示名，取自包内 manifest |
| `author` | 发布者，取自发布配置的 `author` |
| `description` | 插件简介，取自包内 manifest |
| `repository` | 源码仓库，`owner/repo` 形态 |
| `releases[].version` | 版本号，取自包内 manifest |
| `releases[].apiVersion` | 插件 API 版本，取自包内 manifest |
| `releases[].minAppVersion` | 最低宿主版本，取自包内 manifest |
| `releases[].publishedAt` | 发布时间，秒级 UTC（形如 `2026-01-31T09:00:00Z`） |
| `releases[].tag` | Release tag，等于版本号或 `v` + 版本号 |
| `releases[].asset` | Release 资产文件名，须与实际上传的文件名一致 |
| `releases[].sha256` | 资产摘要，64 位十六进制小写 |
| `releases[].readme` | 可选：应用内 Browse 展示的 README 来源（提交 sha 与路径） |

`readme` 决定应用内 Browse 的详情页展示哪一份 README。

它挂在 `releases` 数组里对应版本的那一项上（`releases[].readme`，与 `version`、
`sha256` 同级），**不是 `listing` 顶层的字段**——写错位置放在顶层，宿主会静默忽略、
不给任何提示，看起来「提交成功」但应用内拿不到 README。打包器生成的 `listing` 不含
这个字段，提交前要自己把它加到 `listing.releases[0]` 里。

- **填了 `releases[].readme`**：宿主按其中的提交 sha 与路径，从公开仓库拉取该提交
  下的文件，在 Browse 详情页下方原样展示；
- **不填**：宿主走过渡期的官网快照，本提案的发布 README 不会原样出现在应用内。

因此建议填写，格式如下——注意 `readme` 写在 `releases` 数组的元素里：

```json
{
  "releases": [
    {
      "version": "<版本号>",
      "sha256": "<64 位小写十六进制摘要>",
      "readme": { "commit": "<40 位小写十六进制提交 sha>", "path": "README.md" }
    }
  ]
}
```

`commit` 必须是 40 位小写十六进制提交 sha；`path` 是公开仓库内的相对路径，根 README
即 `README.md`。

手工加入 `readme` 之后有三件事要注意：

1. **加在哪里**：编辑 `plugins/notes/build/community/release-manifest.json`，把 `readme`
   加到 `listing.releases[0]` 里（与 `version`、`sha256` 同级）；如果是从清单里复制出
   `listing` JSON 去提交，就在同一位置加。
2. **怎么核对**：在仓库根目录只跑第三段自检：

   ```sh
   npx tsx scripts/check-community-plugin.ts plugins/notes/build/community/release-manifest.json
   ```

   应为 10 项 PASS。`commit` 不是 40 位小写十六进制、或 `path` 不是仓库内的相对路径
   时，「listing 合法性」一项会 FAIL（Invalid README source）。但 `readme` 写在
   `listing` 顶层时，自检同样 10 项 PASS、发现不了——写没写对层级要自己确认。
3. **何时会丢**：`release-manifest.json` 是打包器的生成物，重新运行一键命令或单独重跑
   打包器都会把它整个重新生成，手工加的 `releases[].readme` 会静默丢失、没有任何
   提示。重新打包后要重新加一次。

## 发布后验证

在应用内走一遍完整流程：

1. **Browse**：按 **Settings → Community plugins → Community catalog → Browse**
   的路径打开目录，确认列表里出现该插件、详情页的安装动作是 `Install`。应用
   界面不展示校验和——宿主在安装时逐字比对下载到的归档与 listing 里的 `sha256`，
   不一致即拒绝安装，因此安装成功即说明校验和一致。详情页下方展示的 README 就是
   公开仓库的根 README（填了 `readme` 字段时）。
2. **安装并启用**：安装后启用插件，确认详情页显示 **Enabled**、没有报错。
3. **创建笔记**：在会话里捕获一条笔记，或在笔记库里新建一条，确认笔记出现在
   笔记库中。
4. **AI 整理**：对一条笔记执行一次 AI 整理，确认整理结果先在对照框里出现、确认后
   才写入正文。这一步需要事先在 LearnHarness 里配置好模型；没有配置模型时该动作
   只会提示不可用，不发请求也不改动笔记。

## 回滚

- 在公开仓库下架或删除该版本的 Release；
- 把官网上的 listing 回退到上一版本（或整条下架）；
- 已安装用户的本地数据不受影响：停用与卸载只移除插件的构建产物，用户自己的笔记与
  文件夹仍留在插件数据目录里，重新安装后原样可用。

## 自检失败对照

| 失败检查项 | 常见原因 | 处置 |
| --- | --- | --- |
| 清单结构 | 清单不是合法 JSON、`schemaVersion` 不是 1，或字段缺失/类型不对 | 删掉手改的清单，重新用一键命令生成 |
| ZIP 文件 | 归档缺失、字节数与清单 `bytes` 不符，或超过归档体积上限 | 重新打包；确认输出目录里的 ZIP 就是清单所指的那个 |
| 校验和 | 归档被改动过，或清单里的 `sha256` 与实际文件不符 | 以实际文件为准重新生成清单，不要手改摘要 |
| listing 合法性 | tag 与版本号不匹配、`publishedAt` 不是秒级 UTC、资产名不合法，或 ID 与核心登记冲突 | 修正发布配置与版本号后重新打包；ID 冲突只能换一个未被登记的 ID |
| ZIP 结构 | 包内成员与清单 `files` 明细不一致，或成员内容被改动 | 重新打包；不要手工往包里塞文件 |
| 包内 manifest | 包内 manifest 缺失、超过 32 KiB，或不满足宿主的解析规则 | 修正源 `plugins/notes/manifest.json` 后重新构建打包 |
| manifest 与 release 一致 | 包内 manifest 的版本/API 版本/最低宿主版本与 listing 不一致 | 确认三处版本号一致后重新打包 |
| 入口文件 | manifest 声明的 `main` / `backend` / `styles` 在包内缺失或为空 | 检查构建产物是否完整，重新构建后再打包 |
| 仅 id 被改写 | 包内 manifest 除了 ID 之外还有字段与源 manifest 不同 | 打包器只改写 ID，出现该问题说明发布包被手工改动过，或源 manifest 在打包之后又被改动过；重新打包 |
| 尺寸上限 | 单个文件超过 16 MiB、累计超过 48 MiB，或包内成员过多 | 精简构建产物后重新打包 |
