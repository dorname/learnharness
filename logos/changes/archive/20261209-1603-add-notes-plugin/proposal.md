# 变更提案：add-notes-plugin

> module: core | created: 2026-12-08

## 变更原因
基线盘点（`logos/resources/reference/core-system-map.md` + `core-scenario-candidates.md`）确认：LearnHarness 没有「记笔记」能力——约 50 个 API route 与 5 个页面中无笔记 CRUD，含 `note` 的组件仅导入队列（`components/notes-import.tsx`）。因为学习过程中「随手记下自己的理解」没有出口 → 导致学习者只能离开应用在外部记录 → 造成学习上下文与个人笔记割裂，与产品「知识沉淀跨会话携带」的理念相悖。现有最近机制均不满足：笔记导入（`app/api/graph/import/route.ts`）只单向消费外部文件、不能创建；思考字段随会话保存但不可组织与检索。本提案经插件体系（API v1）新增 `notes` 插件补齐捕获→组织→AI 整理的闭环。

## 最小实现论证

> S35/S09：本段**不进 canonical 必填章节**——缺段、未填、占位残留三者均不触发任何检查。
> 它是自律提示，作用在设计发生**之前**；事后的规模信号由 change-lint 的观测 warning 承担。

- 先检索既有机制：
  1. **笔记导入**（`app/api/graph/import/route.ts` + `components/notes-import.tsx`）：只把外部文件送进提取管线，无创建/编辑/组织能力——不满足，但反向通路（笔记导出 md → Extract files 进图谱）可零成本复用；
  2. **思考字段**（会话 `ChatRecord`）：随答题提交的自由文本，无可检索的组织形态、无 AI 整理入口——不满足；
  3. **drawing-pad 插件**（`plugins/drawing-pad/`）：证明「插件自持数据 + 自有视图」路径可行——复用其模式，不复制其代码；
  4. **宿主受控组件**（`src/core/plugin-ui.ts` 的 `ctx.ui` 方法：`mountTree`/`mountMarkdown`/`mountButton`/`mountBadge`/`openDialog`/`openMenu`）：树/预览/按钮/菜单/对话框全部现成——直接复用，不新建 UI 机制；多行 Markdown 编辑采用插件自有 `<textarea>`（因宿主 `mountComposer` 为聊天 Enter 发送模型，不适合长文笔记撰写）。
- 为什么不能更小：
  - 只做会话捕获、不做独立笔记库：捕获的内容无处管理与检索，是半成品；
  - 砍掉 AI 整理：「捕获→沉淀→整理」是本插件相对系统记事本的核心差异化，砍掉则价值不成立（用户已拍板 v1 即含）；
  - 砍掉 agent 代记：教学场景内「让 teacher 帮我记」是插件与学习主路径的联动锚点，砍掉则退化为外挂编辑器。
- 本提案主动砍掉的：
  - 与笔记对话的 managed agent（`ctx.agents`）→ 留 v2，避免 v1 引入持久会话与恢复复杂度；
  - 批量整理 result worker（`ctx.workers`）→ 留 v2，v1 单条整理已覆盖核心价值；
  - `registerCodeBlock` 笔记渲染器、`registerSubmissionInterceptor` 提交拦截摘要 → 无明确场景驱动，不预建；
  - 富文本/所见即所得编辑器 → 纯 Markdown 已满足，宿主 `mountMarkdown` 现成；
  - 笔记自动进提取管线 → 契约禁止插件写核心数据，保留「导出 md → 宿主 Extract files」的手动复用链路。

## 变更类型
需求级（新增用户可感知能力「笔记捕获与整理」，需新增需求场景 S01、功能规格、UT/ST 测试用例与插件代码；API / DB / 编排测试因模块 `skip_phases: [api, database, scenario]` 豁免，不属于本次最小更新范围）

## 变更范围
- 影响的需求文档：CREATE `logos/resources/prd/1-product-requirements/core-01-requirements.md`（新增 S01 场景与 GIVEN/WHEN/THEN 验收条件）
- 影响的功能规格：CREATE `logos/resources/prd/2-product-design/1-feature-specs/core-S01-notes.md`（笔记插件交互与能力规格）
- 影响的业务场景：S01「笔记捕获与整理」（新增，取 `scenario_counter.next_id=1`）
- 影响的 API：无（插件经 `ctx.handle` 私有 RPC 通道，不新增 HTTP API；`skip_phases` 含 api）
- 影响的 DB 表：无（插件数据为本地 JSON/JSONL 纯文件，无数据库；`skip_phases` 含 database）
- 影响的编排测试：无（`skip_phases` 含 scenario）
- 影响的测试用例：CREATE `logos/resources/test/core-S01-test-cases.md`（UT-S01-xx / ST-S01-xx）
- 影响的代码：`plugins/notes/`（manifest.json、main.js、backend.cjs、store.cjs、styles.css、tests/）；`core-plugins.json`（若纳入核心插件分发则登记 id）；根 `tests/notes-plugin.test.ts` 与 `tests/notes-plugin-ui.test.tsx`（真实宿主后端与真实 `PluginUiHost` 集成测试）

## 部署影响
- 是否需要部署：否
- 部署原因：纯本地功能插件，运行于用户本机 LearnHarness 进程内（后端 CommonJS 边车 + 前端同页模块），不触及任何服务端；仓库无 `logos/environments.yaml`（无已登记部署目标与部署脚本）
- 影响环境：无
- 是否涉及数据迁移：否（新插件新建 `plugins/notes/data/`，不读写既有学习数据）
- 是否需要回滚预案：否（插件默认禁用，禁用即完全移除功能面；数据留存于插件目录可手动清理）
- 是否需要 smoke：否（无部署对象即无 smoke 对象）

## UI/UX 变更声明

```yaml
ui_impact: false            # 判定依据：logos-project.yaml 模块未登记 product_type（非 GUI 枚举），判定层按非 GUI 处理、不产出 ui-ux-pro-max 原型。如实披露：插件自身含新视图界面（registerView 自绘，不修改宿主既有页面结构）
design_system_mode: fallback   # generated | fallback（fallback 时须填 design_system_fallback_reason）
design_system_fallback_reason: "product_type 未登记，本次不产出设计系统原型；插件界面复用宿主受控组件（mountTree/mountMarkdown/mountButton/mountBadge/openDialog/openMenu）的既有视觉体系，编辑区采用插件自有受控 textarea"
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
    reason: "插件数据为全新本地文件（plugins/notes/data/ 下 notes.jsonl + folders.json，原子写）；对既有学习数据仅经 ctx.learning 只读，契约禁止插件写核心数据（plugin-architecture.md Non-goals），无迁移"
  compatibility:
    status: none
    reason: "纯新增可选插件（默认禁用），不修改任何既有组件契约；现有 5 个插件（含同模式的 drawing-pad）与插件宿主共存模式已验证"
  security_privacy:
    status: none
    reason: "笔记本地明文存储，与宿主 chats/graph 同级口径（docs/getting-started.md 数据与隐私节）；AI 整理经 ctx.inference 复用宿主模型准入与用量记账（plugin-inference.ts，无凭证 DTO 暴露），不新增外部依赖"
  public_release:
    status: none
    reason: "插件随仓库分发（如纳入 core-plugins.json 则随构建产出），默认禁用，无独立发布承诺"
  external_commitment:
    status: none
    reason: "无新外部服务承诺；AI 整理使用用户已配置的模型通道，未配置时按宿主语义诚实不可用"
decisions:
  - id: C01
    category: product
    source: user
    choice: "定位选「C 混合：捕获+整理」——独立笔记库 + 多入口捕获 + 分期 AI 整理"
    reason: "覆盖学习手记与个人知识库两类价值，「捕获→沉淀→整理」闭环契合产品知识沉淀理念（用户于设计讨论中拍板）"
  - id: C02
    category: product
    source: user
    choice: "v1 即含单次 AI 整理（单条笔记的整理/摘要按钮，ctx.inference 单次调用）"
    reason: "实现轻、直接兑现核心差异化；对话/批量整理留 v2（用户于设计讨论中拍板）"
  - id: C03
    category: product
    source: user
    choice: "给 teacher/practice 注册 save_note 工具与配套指令，支持学习者让 agent 代记"
    reason: "插件与教学主路径的联动锚点（用户于设计讨论中拍板）；工具描述措辞需避免干扰教学主路径"
unresolved: []
defaults:
  - "溯源交互降级为文本引用（记录会话标题+消息 id+引文）：仓库事实——src/core/plugin-ui.ts 无导航 API，plugin-view-context.md 明确快照不跟随导航"
  - "笔记进图谱走「导出 md → 宿主 Extract files」手动复用链路：契约禁止插件写核心数据，零新代码"
  - "数据格式采用 notes.jsonl 追加账本 + folders.json：仿宿主 graph 账本惯例与原子写要求"
```

## 变更概述
新增 `notes` 可选插件（默认禁用），为 LearnHarness 补齐「捕获→组织→AI 整理」的笔记能力。v1 交付四项能力：①**笔记库视图**（`registerView` 主内容区视图：文件夹树 + 插件自有 `<textarea>` 多行 Markdown 编辑与自动保存 + `mountMarkdown` 预览，复用宿主 `mountTree`/`mountMarkdown`/`mountButton`/`mountBadge`/`openDialog`/`openMenu` 受控组件）；②**多入口捕获**（教学/练习会话顶栏「Save note」动作读取 `context.view` 冻结快照与页面选区摘录、侧栏入口、独立快捷键 `mod+shift+s` 捕获 / `mod+shift+n` 库内新建）；③**agent 代记**（`registerTools` 给 teacher/practice 追加 `save_note` 工具，学习者可自然语言让 agent 代记）；④**单次 AI 整理**（`ctx.inference` 调已配置模型对单条笔记摘要/结构化，结果经 `openDialog` + `mountMarkdown` 对照确认后应用）。

数据层为插件自有本地文件（`plugins/notes/data/notes.jsonl` 追加账本 + `folders.json`，经 `ctx.handle` 私有 RPC + 原子写）；对既有学习数据仅经 `ctx.learning` 只读。捕获自动记录溯源（来源会话标题 + 消息 id + 引文，文本引用形态——宿主无导航 API）。

边界：不写核心学习数据（契约硬禁）；笔记进图谱走「导出 md → 宿主 Extract files」手动复用链路（零新代码）；不做富文本编辑、笔记问答（managed agent）与批量整理（worker）——留 v2。
