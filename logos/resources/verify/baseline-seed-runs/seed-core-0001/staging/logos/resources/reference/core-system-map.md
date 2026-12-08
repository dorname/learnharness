# LearnHarness 系统地图（逆向基线）

> 本文档为 OpenLogos 存量项目接入（brownfield-adopter）的逆向基线产物，基于仓库源码逆向调查生成。
> 模块：core ｜ 生成日期：2026-12-07 ｜ 主要依据：`docs/architecture.md`、仓库源码（基线 commit `e672f28e`）。
> 本文档描述「现状是什么」，不构成新需求或变更指令；修改须走 OpenLogos 变更流程。

## 一、产品概览

LearnHarness 是一个**面向个人学习者的 AI 教学 agent 桌面应用**（"An agent harness for learning"）。
核心主张：用 AI agent 规划并教授课程——先**测量**学习者当前理解边界，再**规划**从起点到目标的依赖图，
随后**逐步教学**（每一步建构在已理解的前提上），并以独立的**练习**会话巩固；全部学习沉淀为持久的
**知识图谱**（命题 + 推理链），跨会话携带。

四步教学环（Measure → Plan → Teach → Practice）在代码中对应「同一 transcript 上的三种 agent
（prober / teacher / practice）+ 阶段派生」，Plan 不是独立服务而是 teacher 的 `plan_init` 工具 + 派生状态。

## 二、运行形态与技术栈

- **技术栈**：Next.js 16（App Router，`output: "standalone"`）+ React 19 + TypeScript + Tailwind CSS 4
  + Electron 44。Agent 引擎为 `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai` 1.7.0（"Pi" 框架，
  BYOK 联邦 provider 目录）。测试：node:test + tsx（`npm test` → `tests/*.test.ts(x)`），无 jest/vitest。
- **双重运行形态**：
  1. Web 开发：`npm run dev` 起 `next dev -H localhost`；
  2. 桌面：Electron 壳（`electron/main.cjs`）是「薄启动器 + 安全守卫」——以
     `process.execPath + ELECTRON_RUN_AS_NODE=1` 把 `.next/standalone/server.js` 作为子进程拉起在
     127.0.0.1（动态空闲端口），窗口加载该本地服务。**全部业务逻辑在 Next server，Electron 壳不含应用逻辑**。
- **数据/密钥 seam**：环境变量 `LH_DATA_DIR`（→ userData/data）与 `LH_AUTH_FILE`（→ userData/auth.json，
  0600 明文 BYOK key map）；未设置时落仓库 `data/` 与根 `auth.json`（`config.ts`）。
- **打包分发**：electron-builder；mac arm64 DMG+ZIP（签名+公证）、Windows x64 NSIS（未签名）、
  Linux x64 AppImage/deb。真实 server 经 `scripts/build-server.mjs` 整编后置于 asar 之外
  （native `.node` 无法从只读 asar 加载）；三平台应用内更新（electron-updater → GitHub Releases）。

## 三、代码分层与目录职责

| 路径 | 职责 |
| --- | --- |
| `app/` | Next.js 页面与全部 HTTP 传输层。页面仅 5 个：`/`（首页=图谱）、`/chat/new`、`/chat/[id]`、`/settings`、`/plugins/[pluginId]/[viewId]`；`app/api/` 下约 50 个 route（chat、chats、graph、keys、models、plugins、stt、search、settings、subscriptions、themes、claude-code、custom-provider） |
| `src/` | 框架无关核心 + 服务组合，四层：`core/`（纯域算法与投影，无 IO）、`server/`（组合根、HTTP 服务、准入/存活）、`agent/`（agent 构建、工具、provider 流）、`store/`（文件系统适配器）。eslint 强制分层（core 不 import IO 层等） |
| `components/` | 浏览器端 UI（React client 组件）：会话视图、图谱画布、题目 dock、练习卡、听写、附件、侧栏、插件宿主 UI 等 |
| `lib/` | 少量共享工具（bounded-form-data、notes-import-limits 等） |
| `plugins/` | 5 个功能插件源工程：flashcards（FSRS）、coding-questions、drawing-pad、rich-code-blocks、ui-showcase |
| `skills/` | 两份 agent skill：`learnharness`（只读解读本地学习数据）、`learnharness-plugins`（插件开发指导） |
| `core-plugins.json` | 4 个目录选定的「核心插件」id 清单 |
| `proxy.ts` | Next proxy（middleware）：经 `src/server/desktop-access.ts` 的同源能力守卫保护全部 `/api` 方法（含 SSE） |
| `instrumentation.ts` | Next instrumentation：nodejs runtime 下初始化远端模型目录 + 插件宿主单例（globalThis 锚定） |
| `config.ts` | 路径/数据 seam 常量：ROOT、PATHS、LEDGER_FILES、SETTINGS_FILE、AUTH_FILE、ModelRole 枚举 |
| `electron/` | 桌面壳：main.cjs、preload、订阅子进程与 IPC、browser-service（CDP 浏览器助手）、attachment-picker、updater |
| `tests/` | 数百个 node:test 套件（chat-flow、practice-flow、extraction、turn-recovery、plugin-* 等） |

## 四、核心子系统

### 4.1 会话与回合引擎

- **会话（conversation）**：durable `ChatRecord`（`data/chats/<id>.json`）：native `LhMessage[]`、设置、
  可选 plan、用量日志、图片快照、side chats。`kind` 缺省为 teaching，`practice` 选 practitioner。
- **回合（turn）**：每回合从已存历史构建全新 native Pi `Agent`（非 HTTP 连接、非单次生成），可发起多次
  模型调用并执行工具。`app/api/chat/route.ts` → `src/server/chat-handler.ts`（准入、409 竞争回合、
  write-ahead 输入持久化、结算落盘含中止时的部分输出）。
- **双投影**：`toLlmMessages`（`src/core/native-messages.ts`，模型视角：剥离应用元数据、应用压缩切点）
  与 `projectView`（`src/core/view.ts`，UI 视角：消息、题目/问题 dock、artifacts）。
- **流式与恢复**：`src/server/pi/ui-stream.ts` 发射 native agent 事件；`components/session-core.ts`
  持有重挂接、有界 409 恢复与规范化状态采纳。断开浏览器只分离视图不终止 agent。

### 4.2 教学 / 练习 agent 家族（Measure → Plan → Teach → Practice）

`src/agent/teacher-agent.ts`（`AgentKind = "prober" | "teacher" | "practice"`）：同一 transcript、
不同 prompt 与工具集，**每回合无状态重建 agent**。

| Agent | 交互工具 | 其他工具 |
| --- | --- | --- |
| Prober（测量） | `probe`/`recall`、`ask_user_question`、`probe_done` | 只读文件、research/PDF 派发；门控图谱读者 |
| Teacher（规划+教学） | `quiz`/`explain`、`ask_user_question`、`plan_init` | 只读文件、research/PDF/demo/visual 派发；`show_image` |
| Practitioner（练习） | `problem`、`conclude` | 只读文件、research/PDF 派发；`show_image`；门控图谱读者 |

- **阶段派生**：`src/core/phases.ts`（probe→plan 以干净 `probe_done` 结果为界；plan→teach 以首个带
  nodeId 的 `quiz`/`explain` 调用为界）。
- **测验工具是客户端作答**：execute 返回合成终止占位；学习者在 dock 作答，浏览器洗牌选项并对选择题
  判分（`src/core/question-core.ts`、`components/question-dock.tsx`）。
- **计划**：`plan_init`（`src/agent/tools/plan.ts`）「author-once」协议——teacher 提交整张 Mermaid
  `graph TD` 依赖图、可整体重写；node 状态由 quiz 的 nodeId 标签派生。校验：`src/core/plan-tree.ts`
  （唯一 id、无环、版本号）。
- **练习**：`src/agent/tools/practice.ts`——`problem`（出题即终止回合，承诺与解答对学习者不可见）
  + `conclude`（结束并揭示解答），回合级门控（同时最多一个活动题目）。练习结果只记为会话证据，
  不写图谱（普通练习结算跳过提取）。
- **Prompt 组合**：`src/agent/prompts/`（prober/teacher/practice/shared 分片），支持用户覆写。

### 4.3 知识图谱与导入管线

- **数据模型**：命题（GraphNode）+ 联合推出结论的推理链（GraphChain）。**链是存储真相，边是派生视图**
  （`config.ts`、`src/store/graph.ts`）；四本 JSONL 账本 `data/graph/{nodes,chains,sessions,coverage}.jsonl`
  + format.json 版本戳；sources.json / source-organization.json / positions.json / render-settings.json。
- **构建管线**（`src/agent/subagents/extraction.ts`）：
  `extractor`（唯一看到原文的 LLM 阶段）→ `auditor`（身份审计：linkTo 已有节点或新建）→
  `deterministic merge`（合并出处、去重、化简、coverage checkpoint）。
  覆盖指纹只算「教师散文」（`src/core/coverage.ts`）；自动触发阈值默认 4096 token，
  手动触发 `POST /api/graph/coverage/extract`（202/409/503 语义）。
- **读模型**：`graphSnapshot`（`src/core/graph.ts`）派生呈现；簇来自 birth-source 出处而非聚类算法；
  d3-force 增量布局（`src/core/layout*.ts`，positions.json 持久化）。
- **UI**：`components/graph-view.tsx`（自绘 Canvas 2D，簇外壳、节点详情卡、搜索）与
  `components/chain-table.tsx`（链表视图）。
- **笔记导入**：`app/api/graph/import/route.ts`（txt/md/rst/org/adoc/tex/pdf，25 MiB，PDF 本地转
  Markdown 无 OCR，3 并发池）→ 同一提取管线；文件夹组织 `src/server/source-organization.ts`。

### 4.4 模型接入层（BYOK 到底，无出厂默认模型）

- **引擎工厂**：`src/agent/models.ts`——`piModels()` 注册全部内置 provider；`piEngineForSpec` 从已解析
  spec 构造引擎；链路解析为空则诚实 503。
- **槽位/角色**：Strong/Cheap/Vision 三槽 + 9 个 ModelRole（prober、teacher、researcher、demoBuilder、
  visualMaker、pdfReader、extractor、auditor、sideQuestion）（`src/core/settings*.ts`）；会话自出生持有
  模型（从 Strong 槽盖章）。
- **四通道**：
  1. Provider API keys（`src/server/keys.ts`，auth.json ↔ env 反射）；
  2. 订阅连接（ChatGPT / GitHub Copilot / Grok：`src/agent/chatgpt-bridge.ts`、`subscription-bridge.ts`
     等；打包态凭据宿主在 Electron main）；
  3. Claude Code CLI（`src/agent/claude-code/` + MCP 工具桥 `tool-bridge.ts`——经
     @modelcontextprotocol/sdk 把 LearnHarness 工具桥给 CLI）；
  4. 自定义 OpenAI 兼容端点（`src/server/custom-provider.ts`，支持无 key 本地服务器）。
- **UI**：`components/setup-dialog.tsx`（两阶段：连接 → 三槽选择）、`model-picker.tsx`、
  `components/settings/*`。

### 4.5 后台任务

- research / PDF / demo / visual 工具持久化 job、确认派发、独立 worker（`src/agent/subagents/runner.ts`）。
- worker 完成 ≠ 会话投递：`src/server/jobs.ts` 经 wake 管线在 native 边界 steering 活跃 agent 或唤醒
  空闲会话；重启恢复重建未完成义务。**单进程 JSON 文件协调，非事务队列**。
- 进程级 FIFO 准入门限并发后台模型请求（默认 8，`agent.workerRequestConcurrency`）。

## 五、数据存储布局（本地纯文件，无数据库）

| 数据 | 文件 |
| --- | --- |
| 会话、计划、用量、图片快照、侧问 | `chats/*.json` |
| 后台计算与投递义务 | `jobs/*.json` |
| 命题、链、检查点、覆盖 | `graph/{nodes,chains,sessions,coverage}.jsonl` |
| 来源、组织、位置、渲染偏好 | `graph/` 下 JSON map |
| 偏好与 prompt 覆写 | `settings.json`、`prompts/` |
| 核心插件可写记录 | `core-plugin-data/<id>/` |
| 社区插件代码与记录 | `plugins/<id>/{dist,data}/` |
| 密钥与自定义端点绑定 | 独立 `auth.json`（`LH_AUTH_FILE`） |

同步 fs 操作；JSONL 读跳过坏行；整文件写非数据库事务；**一个 server owner per data/auth profile**。

## 六、外部服务边界

| 边界 | 内容 | 代码位置 |
| --- | --- | --- |
| Web 搜索 | Tavily/Brave/Exa/Firecrawl/托管 Ollama 五引擎；无 key 诚实不可用；web_fetch 可无 key 抓已知 URL | `src/core/search.ts`、`src/server/search.ts`、`src/agent/tools/web.ts` |
| 听写 STT | Deepgram（浏览器流式直连）/ Parakeet 端侧（sherpa-onnx 原生 worker，模型显式下载 ~670MB）/ OpenAI / Groq / 自定义转写服务器 | `src/core/dictation.ts`、`app/api/stt/*`、`src/server/{batch-stt,local-stt}` |
| PDF 渲染 | pdfjs-dist + Skia 原生渲染 | `src/agent/subagents/pdf-reader.ts`、`src/agent/tools/pdf-figure.ts` |
| 浏览器执行 | Electron Chromium 经 CDP 做 demo 执行 browser-service；系统 Chrome 兜底 | `electron/main.cjs`、puppeteer-core |
| 图像处理 | photon-node WASM 缩放、resvg SVG 栅格化 | `src/agent/image-processing/` |
| MCP | 仅用于 Claude Code 工具桥 | `src/agent/claude-code/tool-bridge.ts` |
| 更新 | electron-updater → GitHub Releases | `electron-builder.yml` |
| 文件访问 | 只读工具默认可达 server 用户整个 home；敏感路径守卫拒绝 .env/凭据等已知私有位置（纵深防御非沙箱） | `src/agent/tools/fs-shared.ts`、`src/server/file-access.ts` |

## 七、可信本地插件（API v1）

插件可选、默认禁用、如本地程序般受信（无沙箱）。核心包从 `core-plugins/<id>/` 直载，可写记录在
`core-plugin-data/<id>/`；社区工作区在 `plugins/<id>/{dist,data}/`。宿主单例经 `instrumentation.ts`
启动（globalThis 锚定）；`scripts/plugin-loader.cjs` 边车加载外部 CommonJS 后端。支持：只读学习记录、
配置化模型调用、插件托管 agent 会话、分离 worker、有界文档转换、宿主 UI 组件与渲染器（有界题型/
练习题契约）。详见 `docs/plugin-architecture.md` 与 `docs/plugin-authoring.md`。

## 逆向基线来源

```yaml
candidates: []
```
