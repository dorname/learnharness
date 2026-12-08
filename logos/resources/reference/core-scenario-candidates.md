# LearnHarness 场景候选（逆向基线）

> 本文档为 OpenLogos 存量项目接入（brownfield-adopter）的逆向基线产物：从现有代码逆向识别的
> **业务场景候选**清单，供后续 feature-backfill（特性规格补建）时逐候选转化为正式场景登记。
> 模块：core ｜ 生成日期：2026-12-07 ｜ 基线 commit `e672f28e`。
> 候选为「现状识别」而非承诺：登记为正式场景前不构成规格义务。

## 场景候选总览

| # | anchor | 场景 | 用户价值（一句话） | 优先级判读 |
| --- | --- | --- | --- | --- |
| 1 | `teaching-session` | 教学会话 | 从目标出发被测量、被规划、被逐步教到理解 | P0 主路径 |
| 2 | `practice-session` | 练习会话 | 用多变练习把知识练到「不提示也能想起」 | P0 主路径 |
| 3 | `model-setup` | 模型连接与槽位配置 | 首次使用时配好模型来源与三槽位 | P0 前置 |
| 4 | `view-knowledge-graph` | 查看知识图谱 | 看到累积的命题结构与推理链并溯源 | P0 核心资产 |
| 5 | `import-notes` | 导入笔记提取进图谱 | 把既有材料沉淀为可复用知识 | P1 |
| 6 | `background-jobs` | 会话中的后台任务 | 研究/可视化/演示/PDF 异步完成回流教学 | P1 |
| 7 | `dictation-input` | 语音听写输入 | 口述代替打字，思考字段更易填写 | P1 |
| 8 | `attach-files` | 会话中附加本地文件 | 把本地 PDF/图片带入教学且不上传 | P1 |
| 9 | `session-side-question` | 侧边追问 | 对任一段解释浮窗简问简答，不打断主回合 | P1 |
| 10 | `graph-maintenance` | 图谱维护与手动提取 | 管理知识资产：补跑提取、删除、组织 | P2 |
| 11 | `session-management` | 会话管理 | 整理学习历程：文件夹、查找、导出、成本 | P2 |
| 12 | `manage-plugins` | 插件安装与使用 | 用核心/社区插件扩展题型与能力 | P2 |
| 13 | `customize-behavior` | 提示词覆写与主题定制 | 进阶用户自定义 agent 行为与外观 | P2 |

## 候选详述

### 1. teaching-session — 教学会话

- **触发**：用户在首页选择 Teach 并描述想理解的目标。
- **主路径**：prober 用 probe/recall 测验探测理解边界 → 干净 `probe_done` 结束探测 → teacher 经
  `plan_init` 呈现 Mermaid 依赖计划（用户自然回复接受或修改）→ 逐节点 quiz/explain 教学（预测→解释→
  检查），思考字段收集推理过程，困惑在建构前修复。
- **价值**：从学习者真实起点被逐步教到「目标感觉显然为真」。
- **代码证据**：`components/start-session.ts`、`app/api/chats/route.ts`、`src/agent/teacher-agent.ts`、
  `src/core/phases.ts`、`src/agent/prompts/{prober,teacher}/`、`src/server/chat-handler.ts`、
  `components/question-dock.tsx`、`src/agent/tools/plan.ts`。

### 2. practice-session — 练习会话

- **触发**：用户选择 Practice 模式（可先在图谱中选题）。
- **主路径**：practice agent 经 `problem` 出多变练习题（承诺与解答对学习者不可见）→ 学习者提交思考
  过程 → `conclude` 结束并揭示解答 → Next problem 继续。
- **价值**：检索/应用式练习让知识「不被点名也能浮现」。
- **代码证据**：`components/home.tsx`（teach|practice 开关与 graphContext 提交）、
  `app/api/chats/route.ts:22,45-50`、`src/agent/tools/practice.ts`、
  `src/agent/prompts/practice/`、`components/practice-dock.tsx`、`components/practice-cards.tsx`、
  `src/core/practice-problems.ts`。

### 3. model-setup — 模型连接与槽位配置

- **触发**：新用户首次打开应用，或发送主题时模型未配齐（弹出设置对话框，草稿保留）。
- **主路径**：选择连接通道（provider API key / ChatGPT、Copilot、Grok 订阅登录 / Claude Code CLI /
  自定义 OpenAI 兼容端点）→ 验证 → 选 Strong/Cheap/Vision 三槽（无出厂默认，BYOK 到底）→ 开始使用。
- **价值**：用自己的账号和模型跑起来整个学习环。
- **代码证据**：`components/setup-dialog.tsx`、`components/setup-cta.tsx`、`app/page.tsx`
  （slotsConfigured 门）、`app/api/keys/`、`src/server/keys.ts`、`app/api/claude-code/`、
  `app/api/custom-provider/`、`app/api/subscriptions/`、`components/settings/keys-section.tsx`。

### 4. view-knowledge-graph — 查看知识图谱

- **触发**：用户回到首页（默认即全屏图谱）。
- **主路径**：浏览命题节点与推理链（链表视图或 Canvas 图）→ 查看簇外壳与节点详情卡 → 点开出处
  会话溯源 → 搜索过滤、缩放、渲染设置。
- **价值**：看到「我知道什么、凭什么知道」的结构化积累。
- **代码证据**：`app/page.tsx`、`components/home.tsx`、`components/graph-view.tsx` + `graph-canvas.ts`、
  `components/chain-table.tsx`、`app/api/graph/route.ts`、`src/core/graph.ts`、
  `app/api/graph/render-settings/route.ts`。

### 5. import-notes — 导入笔记提取进图谱

- **触发**：用户在图谱入口使用 Extract files（文件或文件夹选择器）。
- **主路径**：选择支持类型文件（txt/md/rst/org/adoc/tex/pdf，≤25 MiB，3 并发）→ PDF 本地转 Markdown
  （无 OCR）→ 走 extractor→auditor→merger 管线沉淀为命题与推理链 → 在文件夹层级中组织来源 →
  查看逐文件结果（完成/部分/失败/中止/忙）。
- **价值**：既有学习材料变成跨会话可复用的知识资产。
- **代码证据**：`app/api/graph/import/route.ts`、`components/notes-import.tsx` +
  `notes-import-queue.ts`、`lib/notes-import-limits.ts`、`src/server/source-organization.ts`、
  `components/source-folder-tree.tsx`。

### 6. background-jobs — 会话中的后台任务

- **触发**：教学中 teacher 派发异步任务（research / demo / visual / pdf）。
- **主路径**：工具调用即确认派发（fire-and-forget ack）→ 独立 worker 执行（web 搜索+抓取研究、
  标注图像生成、交互式演示构建、PDF 阅读）→ 完成后经 wake 管线回流会话 → 教学继续；活动 dock 可见
  进度。
- **价值**：耗时工作不阻塞教学主线，产出直接进入课程。
- **代码证据**：`src/agent/tools/jobs.ts`、`src/agent/subagents/{researcher,visual-maker,demo-builder,
  pdf-reader}.ts`、`src/agent/subagents/runner.ts`、`src/server/jobs.ts`、`components/activity-dock.tsx`。

### 7. dictation-input — 语音听写输入

- **触发**：用户在输入框/思考字段按麦克风或 Mod+D。
- **主路径**：选择引擎（Deepgram 流式 / Parakeet 端侧 / OpenAI / Groq / 自定义服务器）→ 口述 →
  转写文本落入草稿 → 检查后随发送提交；Esc 取消丢弃，正常停止保留。
- **价值**：用自己的话口述推理与反应，比打字更自然。
- **代码证据**：`components/dictation.tsx`、`src/core/dictation.ts`、
  `app/api/stt/{token,transcribe/[engine],local,local/model,custom-key}/route.ts`、
  `src/server/batch-stt.ts`、`src/server/local-stt/runtime.ts`、`components/dictation-language.tsx`。

### 8. attach-files — 会话中附加本地文件

- **触发**：桌面用户点回形针（文件/文件夹）或拖拽到内容区。
- **主路径**：本地路径贴入消息（**非上传**，原件不动）→ agent 在文件访问守卫下读取 →
  teacher 可展示/标注本地图片或从 PDF 页裁剪插图 → 展示/标注结果存为会话快照，不再依赖原文件。
- **价值**：把本地讲义、笔记、代码带进课程而不搬移文件。
- **代码证据**：`components/attach-files-button.tsx`、`components/file-path-drop-zone.tsx`、
  `components/file-path-chip.tsx`、`electron/attachment-picker.cjs`、
  `src/agent/tools/{read,ls,find,grep,learner-image,pdf-figure}.ts`、`src/agent/tools/fs-shared.ts`。

### 9. session-side-question — 侧边追问

- **触发**：学习者对某段解释或题目有疑问——消息气泡入口或选中文本 Ask。
- **主路径**：打开可移动浮窗（或停靠侧栏）→ 辅助模型基于学习者可见的课程文本给简短解答
  （不含答案密钥/内部工具流量，非主回合）→ 可继续多轮 → Cite 可把选段引用插入主输入框。
- **价值**：不打断教学节奏的即时解惑。
- **代码证据**：`components/side-thread.tsx`、`components/use-side-thread.ts`、
  `app/api/chats/[id]/side-chats/`、`src/server/side-chat.ts`、`src/core/side-chat.ts`、
  `components/citation-chip.tsx`。

### 10. graph-maintenance — 图谱维护与手动提取

- **触发**：用户管理知识资产：对某会话补跑提取（失败/中止后）、删除命题或来源、组织文件夹、调整布局。
- **主路径**：手动提取（202 准入/409 忙/503 未就绪）→ 删除命题（连带使用它的链）/ 删除来源（保留他处
  支撑的知识，可选连删会话）→ 拖拽组织来源文件夹 → 位置与渲染偏好持久化。
- **价值**：知识资产长期保持准确、有组织。
- **代码证据**：`app/api/graph/coverage/extract/route.ts`、`components/delete-node-dialog.tsx`、
  `components/delete-source-dialog.tsx`、`src/core/graph-deletion.ts`、
  `src/server/source-deletion.ts`、`app/api/graph/{nodes/[id],sources,positions}/route.ts`。

### 11. session-management — 会话管理

- **触发**：用户在侧栏整理学习历程。
- **主路径**：会话文件夹层级组织 → 会话内查找（find）→ 导出 Markdown → 查看会话成本/上下文统计。
- **价值**：学习历程可回顾、可检索、可归档。
- **代码证据**：`components/sidebar.tsx`、`components/sidebar-folders.tsx`、
  `src/core/session-folders.ts`、`components/session-find.tsx` + `src/core/session-find.ts`、
  `app/api/chats/[id]/markdown/route.ts`、`components/stats-bar.tsx`。

### 12. manage-plugins — 插件安装与使用

- **触发**：用户在 Settings → Core plugins / Community plugins 启用插件，或打开插件视图。
- **主路径**：浏览/启用核心或社区插件（如 flashcards、coding-questions、drawing-pad）→ 插件贡献
  新题型/渲染器/视图 → 在主内容区打开插件视图 → 插件设置各自管理。
- **价值**：不改主程序即可扩展题型与学习工具。
- **代码证据**：`src/server/plugins.ts`（宿主单例）、`src/server/community-plugin-catalog.ts`、
  `app/api/plugins/` + `app/api/plugin-catalog/`、`app/plugins/[pluginId]/[viewId]/page.tsx`、
  `components/plugins.tsx`、`components/settings/plugins-section.tsx`、`plugins/`、`core-plugins.json`。

### 13. customize-behavior — 提示词覆写与主题定制

- **触发**：进阶用户想调整 agent 行为或外观。
- **主路径**：查看可见的系统提示词分段 → 按片段开关并编辑覆写（存 `prompts/` 覆写目录）→
  导入/切换自定义主题。
- **价值**：对教学风格与界面呈现的深度控制。
- **代码证据**：`app/api/settings/prompts/`、`src/store/prompt-overrides.ts`、`config.ts`
  （PROMPTS_OVERRIDE_DIR）、`components/settings/prompt-segment-{dialog,row}.tsx`、
  `app/api/themes/`、`src/core/themes.ts`、`components/settings/theme-cards.tsx`。

## 逆向基线来源
```yaml
candidates:
  - key: core::119d85333b7c
    anchor: model-setup
    display: 模型连接与槽位配置
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::4dacec05a069
    anchor: graph-maintenance
    display: 图谱维护与手动提取
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::74c260fc1fc0
    anchor: dictation-input
    display: 语音听写输入
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::8905cf7ebbd9
    anchor: attach-files
    display: 会话中附加本地文件
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::900f15602187
    anchor: session-side-question
    display: 侧边追问
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::9e017fa58964
    anchor: manage-plugins
    display: 插件安装与使用
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::9f2126ee1fd8
    anchor: background-jobs
    display: 会话中的后台任务
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::a122fb282d7f
    anchor: import-notes
    display: 导入笔记提取进图谱
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::b2d582d61f1f
    anchor: session-management
    display: 会话管理
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::c473bd94b785
    anchor: customize-behavior
    display: 提示词覆写与主题定制
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::d9f228b0d567
    anchor: practice-session
    display: 练习会话
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::df74c0c5a7a4
    anchor: teaching-session
    display: 教学会话
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
  - key: core::ed33e53c339c
    anchor: view-knowledge-graph
    display: 查看知识图谱
    state: active
    verified: false
    aliases: []
    superseded_by: []
    retired_by: null
    retire_event_id: null
```
