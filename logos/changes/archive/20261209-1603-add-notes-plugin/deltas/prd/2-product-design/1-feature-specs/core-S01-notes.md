## ADDED — S01 笔记插件（notes）功能规格

> 模块：core ｜ 场景：S01 笔记捕获与整理 ｜ 需求追溯：`core-01-requirements.md` S01-AC-01 ~ S01-AC-07
> 交付形态：可选本地插件 `plugins/notes/`（插件 API v1），默认禁用。

## 一、功能定位与边界

`notes` 插件为 LearnHarness 补齐「捕获 → 组织 → AI 整理」的笔记闭环。全部能力经插件 API v1 交付，不修改宿主源码：

| 能力 | 契约 API | 需求追溯 |
| --- | --- | --- |
| 笔记库视图 | `registerView` + 插件自有 `<textarea>` 编辑器 + `ctx.ui`（`mountTree`/`mountMarkdown`/`mountButton`/`mountBadge`/`openDialog`/`openMenu`） | S01-AC-06 |
| 多入口捕获 | Actions（`top-bar` sessions / `sidebar` / `keyboard`）+ `context.view` 冻结快照 | S01-AC-01 |
| agent 代记 | `registerTools`（`save_note`）+ `registerInstructions` | S01-AC-02 |
| 单次 AI 整理 | `ctx.inference`（复用宿主模型准入与用量记账） | S01-AC-03/04 |
| 持久化与宿主生命周期 | `ctx.handle` 私有 RPC + `ctx.dataDirectory` 原子写 + `ctx.events` 刷新通知 + 标准 `activate(ctx)` 清理契约 | S01-AC-05/07 |

编辑器选型说明：宿主 `ctx.ui.mountComposer` 遵循聊天输入约定（Enter 即发送、仅 Shift+Enter 换行），不适合长文 Markdown 笔记撰写；因此编辑区采用插件自有受控多行 `<textarea class="nt-editor-textarea">`，预览态仍使用宿主 `mountMarkdown`。

边界（对齐需求文档 §5.3）：不写核心学习数据；对会话/图谱仅 `ctx.learning` 只读；无 managed agent、无 worker、无富文本、无自动进图谱。

## 二、笔记库视图

主内容区专有视图（`registerView`），三区布局，遵循**重绘隔离与严格资源清理**：后台刷新不得重建正在编辑的输入控件或打断焦点/光标，树与列表重绘前必须释放上一轮挂载的所有 `ctx.ui` widgets 并中止对应子 `AbortController`。

**离开当前笔记的统一约束**：任何改变「当前选中笔记」或离开笔记库的操作——点击列表中的另一条笔记、点击「New note」或触发 `new-note` 快捷键、点击树上的文件夹或「All notes」、捕获保存后选择在笔记库中打开、点击归属栏「Open session」回跳来源会话——都必须先把当前笔记的草稿 flush 落库再切换；flush 失败时阻止本次切换，保留编辑区草稿与 `role="alert"` 错误提示待学习者处理（重试保存或复制内容）。保存写入期间的新输入不得丢失：flush 完成后若草稿相对账本仍有改动，则继续补存。

1. **左：文件夹树**——`ctx.ui.mountTree` 受控树，数据源 `folders.json`：
   - 顶部提供「All notes」入口与新建文件夹按钮（`mountButton`）；新建文件夹对话框支持选择父文件夹以组织多级层级；
   - 每个文件夹行的计数列展示该文件夹及其全部子孙文件夹下的真实笔记总数；
   - 仅当文件夹拥有子文件夹（`children.length > 0`）时渲染展开箭头（`disclosure`）；
   - 文件夹行菜单触发按钮使用内联 SVG 图标并配语义化无障碍 `label`（符合宿主 `validateButton` 强校验）；行菜单（`openMenu`）提供「New subfolder」「Rename folder」「Delete folder」；文件夹名称与行菜单按钮位于同一水平行（窄树列下名称省略号截断并以 `title` 提供完整名称），计数列紧凑排布；对话框生命周期绑定视图级 `signal`，防止重绘提前销毁对话框；
   - 点击文件夹或「All notes」先 flush 当前笔记草稿（见上文统一约束），再切换文件夹并清空选中笔记；
   - 新建子文件夹后自动展开其父文件夹，新文件夹即时可见；
   - 当前选中文件夹被删除（含随父文件夹级联删除）后自动回落到「All notes」；
   - 删除文件夹不删除其内笔记，笔记内容完整保留并归入未归类（`folder_id: null`）。
2. **中：笔记列表**——始终按 `updated_at` 倒序（最近更新在前；时间相同则保持后端返回顺序）展示「All notes」或当前选中文件夹（含其全部子孙文件夹）内的笔记；排序在前端统一执行，不依赖最近一次后端调用的返回顺序，后端各写接口返回的笔记集合同样按此顺序：
   - 顶部提供「New note」按钮（`mountButton`，先 flush 当前笔记草稿——失败则不新建——再立即创建一条归入当前选中文件夹的新笔记并聚焦编辑区，无需先填表单弹窗）、轻量本地搜索框（按标题、正文、来源会话标题不区分大小写匹配）以及来源筛选器（`All` / `Session` / `Agent` / `Manual`）；三者布局固定：搜索框独占列表栏首行，来源筛选器与「New note」位于次行（分列左右），任何宽度下都不被挤散；学习者离开一条仍为空的笔记（正文为空且标题仍为默认占位 `Untitled`）时自动删除该空笔记，避免误触新建后笔记库被空笔记堆满（清理失败不阻塞切换）；同一时刻只允许一个「离开/切换笔记」流程进行中，进行中的重复触发忽略；
   - 条目展示标题、摘要（正文首个非空行；该行去除行首 Markdown 标题标记并去首尾空白后与标题相同时取下一个非空行，避免重复——默认标题由 `# 标题` 自动补全而来时摘要不得再重复显示该行）、更新时间（与归属栏同一格式）、来源徽标（`mountBadge`：`manual` / `session` / `agent`）与行菜单按钮（内联 SVG 图标 + 语义化 `label`，菜单含移动至文件夹、重命名、导出 .md、删除）；
   - 每次列表重绘前显式 `dispose()` 上一轮挂载的 `mountBadge`/`mountButton` 并中止子 `AbortController`，避免 portal 泄漏；
   - 区分三种空态：笔记库无笔记时展示新建引导；搜索或筛选无匹配时展示「无匹配结果」与一键清空筛选按钮；选中文件夹内没有笔记且未启用搜索/筛选时展示「文件夹为空」提示（不出现清空筛选按钮）。
3. **右：编辑与预览区**——当前选中笔记的撰写、阅读、溯源与操作区：
   - 顶部操作条包含可编辑标题输入框（`maxlength=200`；标题去首尾空白后落库，保存状态按归一后的标题与账本比较；用户清空标题框视同未改写标题，保存时按默认标题规则自动补全，不落库空白标题）、保存状态标签（`Unsaved` / `Saving…` / `Saved`；尚未做过任何保存动作、且草稿与账本一致的笔记不显示标签）、即时保存按钮（「Save」）、编辑/预览切换、「Refine」「Export .md」「Delete」；
   - 标题下方展示清晰溯源与归属栏：来源徽标、来源会话标题（`session` / `agent` 来源时）、所属文件夹下拉选择器（选中即保存归属）、更新时间，以及捕获引文摘录（`captured_text` 存在时；超过 160 字符截断展示，并以 `title` 属性提供全文）；
   - **归属栏随数据同步**：后台刷新（`notes-changed`、保存完成、经行菜单移动或重命名笔记、文件夹增删改）后，归属栏的文件夹下拉、更新时间、来源会话标题与引文摘录必须反映最新数据（当前笔记换了文件夹，下拉即显示新文件夹；其所属文件夹被重命名，下拉选项文本同步）；归属数据未变化的刷新不得重建该栏控件，以免打断正在展开的下拉；编辑区输入控件的重绘隔离规则不变；
   - **来源会话回跳**：`session` / `agent` 来源且带 `session_id` 的笔记在归属栏提供「Open session」按钮，手工笔记没有该按钮。点击时依次：先 flush 当前笔记草稿（落库失败则阻止并保留 `role="alert"` 提示）；再确认来源会话仍然存在（已删除则停留原地并给出 `role="alert"` 提示，不跳转）；最后经宿主导航（`ctx.app.openSession`）打开该会话；
   - **编辑态**使用插件自有 `<textarea class="nt-editor-textarea">` 多行 Markdown 源码编辑器：
     - Enter 正常换行；`Ctrl/Cmd+S` 即时保存（监听绑定在编辑区容器上：标题框、正文编辑态与预览态下均可用，并阻止浏览器默认的「保存网页」行为）；手动保存（`Ctrl/Cmd+S` 与「Save」按钮）与自动保存同口径——仅当草稿与账本不一致时才写入，没有改动时不发起写入、不追加冗余账本行（避免更新时间无谓前移导致列表跳动），只把保存状态标签置为 `Saved` 作为操作反馈；
     - 自动保存：输入停顿约 2 秒（测试可通过 `activate(ctx, { autosaveDelayMs })` 注入时长，默认 `2000`）自动落库；离开当前笔记（见上文统一约束）、切换预览、触发 AI 整理/导出或卸载视图前自动 flush 未保存改动；保存状态标签以「草稿是否与账本一致」为准——保存完成时若期间又有新输入则保持 `Unsaved` 并继续安排自动保存，不得短暂误显示 `Saved`；输入后草稿又回到与账本一致（改了又改回原样）时立即如实回到 `Saved` 并取消待触发的自动保存，不得停在 `Unsaved` 诱使学习者反复手动保存（尚未做过任何保存动作的笔记此时保持无标签，同样不会诱发保存）；
     - 保存失败时不得丢弃当前编辑内容，保持未保存状态并在编辑区顶部展示 `role="alert"` 内联错误提示；保存成功后清除该提示；
     - 默认标题自动补全：当已落库标题为默认占位（`Untitled`）且用户未主动改写标题框时，保存时取正文首个非空行（仅去除行首 Markdown 标题标记 `#`~`######` 后随空白或行尾的情形，截断至 200 字符）作为标题；经列表行菜单重命名当前选中笔记后，编辑区标题框与标题草稿同步为新标题，后续保存不得把标题改回旧值；
     - **更新时间格式**：列表行与归属栏统一使用不带秒的本地化短格式（跟随系统区域设置，如 `Dec 9, 4:17 PM`；非当年的笔记带年份），完整时间以 `title` 属性提供；列表行的时间列在窄列下省略号截断，不得撑破列表行或被静默裁切；
   - **预览态**使用宿主 `mountMarkdown` 渲染完整 Markdown；
   - **默认编辑态与选中即聚焦**：笔记库默认处于编辑态（应用启动后、重新进入笔记库后同样如此；学习者在同一次使用中切到预览后保持预览，直到再次切换或新建笔记）；选中笔记后把焦点交给编辑区（编辑态聚焦 `<textarea>`，预览态聚焦编辑区容器），点击笔记后可直接开始输入；点击已选中的笔记行同样把焦点交回编辑区；键盘用户不因列表重绘丢失焦点；
   - **布局**：编辑态 `<textarea>` 与预览面板纵向填满编辑面板的可用高度（`<textarea>` 最小高度 260px）；三区布局以笔记库自身的可用宽度（容器查询，而非窗口宽度）为准分三档自适应：可用宽度达到 1100px 时三列并排，树与列表列分别封顶 240 / 320px，编辑区占满余量；可用宽度在 760px ~ 1099px 时三列按约 `0.85 : 1.15 : 2` 的比例分配（下限 170 / 200 / 320px），编辑区约占一半宽度；可用宽度不足 760px（涵盖 640×600 最小窗口、960×600 展开侧栏、720×600 半屏、1024×640 展开侧栏）时转为两列布局——左列（210 ~ 260px）上放文件夹树、下放笔记列表（各自独立纵向滚动），右列为通高编辑区（占满剩余宽度，至少 280px），避免强行三列并排把树列与编辑区挤到难以辨认；从最小宿主窗口（640×600，侧栏折叠）到侧栏展开或折叠的任意窗口宽度，三区均不得出现横向滚动或内容被静默裁切；通用 `.nt-input` 宽度规则不得覆盖紧凑型控件（来源筛选器保持自适应宽度）；
   - **重绘隔离**：收到 `notes-changed` 等后台通知刷新数据时，若当前选中笔记仍存在且编辑器已挂载，仅刷新左侧树与中间列表，不重建 `<textarea>`，不丢失焦点、选区或未保存草稿。

## 三、多入口捕获

| 入口 | Placement | 行为 |
| --- | --- | --- |
| 会话顶栏「Save note」 | `top-bar`（`sessions: ["teaching","practice"]`） | 读取 `context.view` 冻结快照 → 打开捕获对话框（`openDialog`）：优先取页面非空选中文本（`window.getSelection`）为默认摘录，否则回退最近一条助手消息正文（无助手消息时摘录为空、`message_id` 为空串、会话标题回退 `Untitled session`，不报错）；默认标题取选中文本首行，无选中文本时取会话标题（截断至 200 字符）；支持选择目标文件夹；展示溯源信息（来源会话标题与本地化的捕获时间，不展示内部消息 id）→ 提供两个保存入口：「Save note」（主按钮）落库、广播 `notes-changed`、关闭对话框并留在当前会话；「Save & open in Notes」落库、广播后经宿主导航（`ctx.app.openView`）打开笔记库，新笔记处于选中、编辑态并聚焦编辑区（同样先 flush 当前笔记草稿）；任一入口落库失败时对话框保留并显示错误，不跳转 |
| 侧栏「Notes」 | `sidebar` | 打开笔记库视图（不绑定笔记库内新建快捷键） |
| 快捷键 | `keyboard`（分动作绑定） | 拆分为两个独立动作：`capture-note`（默认 `mod+shift+s`，`scope: { sessions: ["teaching","practice"] }`）在会话内等同顶栏「Save note」；`new-note`（默认 `mod+shift+n`，`scope: { views: ["library"] }`）在笔记库视图内先 flush 当前笔记草稿再立即新建笔记并聚焦编辑区 |

溯源数据结构（S01-AC-01）：`source: { kind: "session", session_id, message_id, session_title, captured_text }`；手工新建为 `source: { kind: "manual" }`。`captured_text` 为引文摘录，各写入口（会话捕获与 `save_note` 工具）统一截断至 5000 字符。**溯源回跳**：笔记归属栏提供「Open session」入口（见 §二-3），学习者一键回到来源会话，无需按会话标题在侧栏翻找；内部 `message_id` 仅保留在数据中（供导出 frontmatter 使用），界面不展示。

## 四、agent 代记（save_note 工具）

- `registerTools` 向 teacher 与 practice agent 注册 `save_note` 工具；`registerInstructions` 追加简短使用守则。
- **工具契约与签名**：声明遵循宿主工具装配契约（含必填 `label: "Save note"`、非空 `description` 与合法 JSON Schema）；参数 `save_note(title, body, captured_text?)`——`title` 非空 ≤200 字符；`body` Markdown 非空 ≤50,000 字符；可选 `captured_text` 为代记的原文引文。
- **执行**：工具 handler 经后端落库，`source.kind = "agent"`，溯源记当前会话（`session_id` 由 agent 上下文 `chatId` 注入，不由模型申报），写成功后通过 `ctx.events.emit("notes-changed", ...)` 通知已打开的笔记库视图刷新。
- **指令措辞约束**（避免干扰教学主路径）：守则明确「仅在学习者明确要求记录时调用；一次至多一条；不得以记笔记替代教学回应」。工具返回确认文本（标题 + 落库时间），在会话消息中可见（S01-AC-02）。
- 参数校验失败返回模型可纠正的错误信息（遵循宿主「argument healing 先于语义校验」惯例）；落库失败如实报错，不伪造成功。

## 五、单次 AI 整理

- 入口：笔记编辑/预览区工具条「Refine」按钮；点击前自动 flush 未保存改动。
- 加载与防重入：请求发出期间按钮切换为加载态（「Refining…」并禁用）防止重复触发。
- 模型选择与准入：`ctx.inference` 单次调用，严格校验宿主 `catalog()`——目标槽位存在、模型存在于 `models`、对应 provider `keyPresent` 不为 `false`、思考级别在 `supportedLevels` 内；用户消息携带毫秒级 `timestamp`；无静默降级。
- **应用是两步确认**（S01-AC-03）：结果先在 `openDialog` 中使用宿主 `mountMarkdown` 对照预览「Original」与「Refined」；学习者点击「Apply」才替换正文、更新 `updated_at` 并同步刷新编辑区草稿与 `Saved` 状态；点击「Cancel」或关闭对话框则原内容不变。
- **模型不可用**（S01-AC-04）：准入失败时在视图内联展示诚实错误文案（`role="alert"`），不发推理请求、不改内容、不静默降级。
- 用量经宿主记账（`ctx.inference` 语义），在会话统计口径外按插件推理归属。

## 六、数据模型、后端契约与持久化

```
plugins/notes/data/notes.jsonl     # 追加式账本：一行一 note JSON；读时按 id 合并取最新（仿宿主 graph 账本惯例）
plugins/notes/data/folders.json    # 文件夹层级 { folders: [{id, name, parent_id}] }，整体原子替换写
```

- `note := { id(nanoid), title, body(markdown), created_at, updated_at, folder_id|null, tags[](v1 保留字段，UI 不暴露), source }`
- **后端激活契约**：`backend.cjs` 导出的 `activate(ctx)` 严格遵守宿主 `PluginBackendModule.activate` 契约，不返回普通对象（返回 `undefined` 或清理函数；内部实例可经 `createBackend(ctx)` 导出供单元测试使用）；构建产物 `dist/backend.cjs` 随同依赖 `dist/store.cjs` 可被宿主 `scripts/plugin-loader.cjs` 直接加载。
- 全部写操作经后端 `ctx.handle` 串行执行 + 同目录临时文件 `fsync` + `rename` 原子写（S01-AC-07），写后通过合法事件 topic（`notes-changed`）广播刷新；`ctx.signal` 中止协作检查在每步 await 后执行。
- 坏行跳过（读侧容错，同宿主 JSONL 惯例）；悬空 `folder_id` 归一化为 `null`；删除为追加 tombstone 行（`{id, deleted:true}`），读时过滤。
- **导出 md**：单条笔记导出为 `data/exports/<fileName>.md`，头部 frontmatter 携带 `source`（会话标题/消息 id/时间）与 `exported_at` + 原文正文；导出对话框展示完整落盘路径（`exported.path`）、提供浏览器一键触发 `.md` 文件下载（支持 `URL.createObjectURL` 时生效，无该能力的环境安全降级），并给出宿主图谱导入引导（「Graph → Extract files…」），复用既有提取链路、零宿主改动。

## 七、禁用语义

插件默认禁用；启用/禁用经 Settings → 插件管理。禁用时（S01-AC-05）：全部 actions 注销、视图不可达、`save_note` 工具与指令随激活周期移除，视图级 widgets、子 `AbortController` 与待触发自动保存定时器全部随 `signal` 中止清理（遵循宿主「disable is cooperative、重启中断未完工作」语义）；`data/` 数据保留（可手动清理），重新启用后完整恢复。
