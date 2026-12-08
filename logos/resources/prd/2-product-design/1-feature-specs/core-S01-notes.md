## S01 笔记插件（notes）功能规格（新文件，整文档）

### S01 笔记插件（notes）功能规格

> 模块：core ｜ 场景：S01 笔记捕获与整理 ｜ 需求追溯：`core-01-requirements.md` S01-AC-01 ~ S01-AC-07
> 交付形态：可选本地插件 `plugins/notes/`（插件 API v1），默认禁用。

#### 一、功能定位与边界

`notes` 插件为 LearnHarness 补齐「捕获 → 组织 → AI 整理」的笔记闭环。全部能力经插件 API v1 交付，不修改宿主源码：

| 能力 | 契约 API | 需求追溯 |
| --- | --- | --- |
| 笔记库视图 | `registerView` + `ctx.ui`（`mountTree`/`mountComposer`/`mountMarkdown`/`openDialog`/`mountButton`） | S01-AC-06 |
| 多入口捕获 | Actions（`top-bar` sessions / `sidebar` / `keyboard`）+ `context.view` 冻结快照 | S01-AC-01 |
| agent 代记 | `registerTools`（`save_note`）+ `registerInstructions` | S01-AC-02 |
| 单次 AI 整理 | `ctx.inference`（复用宿主模型准入与用量记账） | S01-AC-03/04 |
| 持久化 | `ctx.handle` 私有 RPC + `ctx.dataDirectory` 原子写 | S01-AC-07 |

边界（对齐需求文档 §5.3）：不写核心学习数据；对会话/图谱仅 `ctx.learning` 只读；无 managed agent、无 worker、无富文本、无自动进图谱。

#### 二、笔记库视图

主内容区专有视图（`registerView`），布局三区：

1. **左：文件夹树**——`ctx.ui.mountTree` 受控树，数据源 `folders.json`；支持新建/重命名/删除文件夹与笔记归入（拖拽或右键菜单 `openMenu`）。
2. **中：笔记列表**——当前文件夹（或全部）笔记条目：标题、摘要首行、更新时间、来源徽标（manual / session / agent）；按 `updated_at` 倒序；顶部新建按钮（`mountButton`）。
3. **右：编辑/预览**——选中笔记的编辑态与预览态切换；编辑用 `mountComposer`（多行 Markdown 源码），预览用 `mountMarkdown`；工具条含「AI 整理」「导出 md」「删除」。

空态：无笔记时显示引导文案与「从当前会话捕获」快捷动作（在会话上下文中可用时）。

#### 三、多入口捕获

| 入口 | Placement | 行为 |
| --- | --- | --- |
| 会话顶栏「存笔记」 | `top-bar`（`sessions: ["teaching","practice"]`） | 读取 `context.view` 冻结快照 → 打开捕获对话框（`openDialog`）：标题输入 + 摘录编辑（预填最近可见课程文本/选中文本，学习者可改）+ 溯源展示（会话标题、消息 id、时间）→ 确认落库 |
| 侧栏「笔记」 | `sidebar` | 打开笔记库视图 |
| 快捷键 | `keyboard`（session / app） | 会话内等同顶栏「存笔记」；笔记库视图内等同新建笔记 |

溯源数据结构（S01-AC-01）：`source: { kind: "session", session_id, message_id, session_title, captured_text }`；手工新建为 `source: { kind: "manual" }`。**无跳转**（宿主无导航 API）：溯源以文本引用呈现，学习者经宿主侧栏按会话标题找回。

#### 四、agent 代记（save_note 工具）

- `registerTools` 向 teacher 与 practice agent 注册 `save_note` 工具；`registerInstructions` 追加简短使用守则。
- **工具签名**：`save_note(title, body, captured_text?)`——`title` 非空 ≤200 字符；`body` Markdown 非空 ≤50,000 字符；可选 `captured_text` 为代记的原文引文。
- **执行**：工具 handler 经后端 `ctx.handle("notes.create")` 落库，`source.kind = "agent"`，溯源记当前会话（sessionId 由 agent 上下文注入，不由模型申报）。
- **指令措辞约束**（避免干扰教学主路径）：守则明确「仅在学习者明确要求记录时调用；一次至多一条；不得以记笔记替代教学回应」。工具返回确认文本（标题 + 落库时间），在会话消息中可见（S01-AC-02）。
- 参数校验失败返回模型可纠正的错误信息（遵循宿主「argument healing 先于语义校验」惯例）；落库失败如实报错，不伪造成功。

#### 五、单次 AI 整理

- 入口：编辑/预览工具条「AI 整理」按钮。
- 流程：`ctx.inference` 单次调用（模型/思考级别沿用宿主目录与用户配置，无 fallback），prompt = 整理守则 + 笔记当前正文；流式或一次性返回整理后 Markdown。
- **应用是两步确认**（S01-AC-03）：结果先在 `openDialog` 中预览（原文/整理后对照），学习者点「应用」才替换正文并更新 `updated_at`；「取消」则原内容不变。
- **模型不可用**（S01-AC-04）：准入失败（未配置/链路空）时按钮反馈诚实错误文案，不发请求、不改内容、不静默降级。
- 用量经宿主记账（`ctx.inference` 语义），在会话统计口径外按插件推理归属。

#### 六、数据模型与持久化

```
plugins/notes/data/notes.jsonl     # 追加式账本：一行一 note JSON；读时按 id 合并取最新（仿宿主 graph 账本惯例）
plugins/notes/data/folders.json    # 文件夹层级 { folders: [{id, name, parent_id}] }，整体原子替换写
```

- `note := { id(nanoid), title, body(markdown), created_at, updated_at, folder_id|null, tags[](v1 保留字段，UI 不暴露), source }`
- 全部写操作经后端 `ctx.handle` 串行执行 + 临时文件改名原子写（S01-AC-07）；`ctx.signal` 中止协作检查在每步 await 后执行。
- 坏行跳过（读侧容错，同宿主 JSONL 惯例）；删除为追加 tombstone 行（`{id, deleted:true}`），读时过滤。
- **导出 md**：单条笔记导出为 `<title>.md`，头部 frontmatter 携带 `source`（会话标题/消息 id/时间）与导出时间；导出文件经宿主图谱 Extract files 导入即进提取管线（复用链路，零新代码）。

#### 七、禁用语义

插件默认禁用；启用/禁用经 Settings → 插件管理。禁用时（S01-AC-05）：全部 actions 注销、视图不可达、`save_note` 工具与指令随激活周期移除（遵循宿主「disable is cooperative、重启中断未完工作」语义）；`data/` 数据保留（可手动清理），重新启用后完整恢复。
