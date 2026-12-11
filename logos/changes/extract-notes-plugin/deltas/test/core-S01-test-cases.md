## MODIFIED — S01 笔记捕获与整理 — 测试用例

> 模块：core ｜ 场景：S01 ｜ 定位：联调回归。用例 ID 与迁出前一致，验证对象是插件仓库（dorname/learnharness-note-plugin）产出的插件能否在本仓库的当前宿主上正常工作；验收条件的定义见插件仓库 `docs/specs/requirements.md`（迁移时副本，S01-AC-01 ~ S01-AC-07）。
> 实现风格：遵循宿主测试惯例（node:test + 注入 fake 引擎/端口/传输）。插件侧单元与后端用例（UT-S01-01 ~ UT-S01-13、ST-S01-01 ~ ST-S01-05）的源码在插件仓库的 `tests/`，由根 `tests/notes-plugin.test.ts` 在系统临时目录的插件副本里运行，并把它们的用例 ID 上报到本仓库的结果文件；真实宿主加载与真实宿主 UI 渲染集成用例（ST-S01-06 ~ ST-S01-09）位于根 `tests/`（`tests/notes-plugin.test.ts` 与 `tests/notes-plugin-ui.test.tsx`）。
> 所有测试代码必须包含 OpenLogos reporter（结果写 `logos/resources/verify/test-results.jsonl`，见 `logos/spec/test-results.md`）；根 `npm test` 须覆盖全部 UT/ST 用例 ID 且每条 ID 独占归属、不得跨测试重复上报。插件仓库不可用时（定位规则见 `core-S02-notes-community-release.md` §二）两组测试整组跳过，这些用例 ID 没有执行结果。

### 一、单元测试用例（UT）

| ID | 名称 | 追溯 | 前置 | 步骤 | 预期 |
| --- | --- | --- | --- | --- | --- |
| UT-S01-01 | 创建笔记写入账本 | S01-AC-01 | data 目录为空 | 调 `ctx.handle("notes.create")` 传合法 title/body | notes.jsonl 追加一行完整 note（id/title/body/created_at=updated_at/source.kind），返回 id 并广播 `notes-changed` |
| UT-S01-02 | 账本读时合并与坏行容错 | S01-AC-07 | notes.jsonl 含同 id 两行（旧/新）+ 损坏 JSON 行 + 悬空 folder_id | 调 `notes.list` | 损坏行跳过；同 id 返回最新行内容且无重复；悬空 `folder_id` 归一化为 `null` |
| UT-S01-03 | 原子写无半写状态 | S01-AC-07 | 注入写中途失败（模拟 rename 前 crash） | 触发 create 后重读目录并恢复重试 | 无 `.tmp` 残留；既有数据完整；故障消失后重试 create 成功 |
| UT-S01-04 | 删除走 tombstone | S01-AC-07 | 已存在笔记 1 条 | 调 `notes.delete(id)` 再 `notes.list`，随后重复删除同 id | 账本追加 `{id, deleted:true}` 行；list 不含该笔记；再次 delete 同 id 幂等不重复追加 |
| UT-S01-05 | 文件夹创建与笔记归入 | S01-AC-06 | 无文件夹 | 创建父/子文件夹 → 笔记归入 → 按文件夹过滤 → 删除文件夹 | folders.json 原子更新；笔记 `folder_id` 生效且按文件夹过滤正确；删除文件夹后笔记保留且 `folder_id` 归 `null` |
| UT-S01-06 | save_note 工具参数校验 | S01-AC-02 | agent 工具 handler 就绪 | 校验工具 `label`；分别传空 title / body 超 50,000 字符 / 合法参数 | 工具含 `label: "Save note"`；非法参数返回可纠正错误（不落库）；合法参数落库且 `source.kind="agent"`、`session_id` 来自注入上下文并广播 `notes-changed` |
| UT-S01-07 | AI 整理模型不可用 | S01-AC-04 | 分别注入空配置、目录缺失模型、provider 无密钥、思考档位不支持四类准入失败 fake；另注入 `slots.cheap` 缺失但 `defaults` 存在的目录 | 依次调 `notes.refine(id)` | 均返回宿主语义的诚实不可用错误，不调用推理完成接口；笔记正文与 `updated_at` 不变；仅 `defaults` 存在时回退使用 defaults 模型 |
| UT-S01-08 | AI 整理确认后应用 | S01-AC-03 | 注入 fake 引擎返回整理文本 | `notes.refine(id)` → 校验请求字段（含 `timestamp`）→ 确认 apply | 预览阶段正文与 `updated_at` 不变；应用后正文替换为整理结果且 `updated_at` 前移 |
| UT-S01-09 | 溯源字段生成 | S01-AC-01 | 分别准备完整会话快照与无助手消息会话快照，以及超过 5000 字符的 `captured_text` | 经捕获 handler 创建笔记 | 完整快照生成完整 `source = {kind:"session", session_id, message_id, session_title, captured_text}`；无助手消息时 `message_id` 为空串、缺省标题回退 `Untitled session`；超长 `captured_text` 被截断至 5000 字符 |
| UT-S01-10 | 导出 md 格式 | §六 | 笔记含溯源 | 调 `notes.export(id)` | 产出 `exports/<fileName>.md` 且内容含 frontmatter（`source` 与 `exported_at`）+ 原文正文 |
| UT-S01-11 | 中止协作检查 | S01-AC-07 | `ctx.signal` 已 aborted | 触发涉及 await 的写操作与读操作 | 操作在副作用前抛出 `AbortError`，无部分写入 |
| UT-S01-12 | 后端 activate 契约 | S01-AC-05 | 加载插件构建产物的 `backend.cjs` 与 fake `ctx` | 调用 `activate(ctx)` 检查返回值与清理钩子 | 返回 `undefined` 或清理函数（非普通对象），满足宿主 `PluginBackendModule.activate` 契约 |
| UT-S01-13 | 写接口返回与列表同序 | S01-AC-06 | 账本预置三条笔记 A、B、C（`updated_at` 各不相同，A 最早、C 最新） | 更新 A 后读取 `notes.update` 返回的笔记集合与 `notes.list` 的笔记集合；新建文件夹并把 B 归入，读取 `notes.folder.create` 与 `notes.update` 的返回集合 | 各写接口返回的笔记集合与 `notes.list` 顺序一致，均为 `updated_at` 倒序（A 在首位）；`updated_at` 相同的笔记保持稳定的相对顺序 |

### 二、场景测试用例（ST）

| ID | 名称 | 追溯 | 前置 | 步骤 | 预期 |
| --- | --- | --- | --- | --- | --- |
| ST-S01-01 | 会话顶栏捕获端到端 | S01-AC-01 | 插件启用；教学会话视图 fixture 就绪 | 点击顶栏「Save note」→ 验证默认标题/选中文本优先摘录/目标文件夹预填 → 确认；另测无助手消息分支 | 笔记落库；笔记库列表立即可见该条目（标题 + 来源徽标 `session` + 溯源）；无助手消息不报错 |
| ST-S01-02 | agent 代记端到端 | S01-AC-02 | 插件启用；teacher agent fixture 就绪 | 触发 `save_note` 工具调用与指令校验 | 工具含 `label` 并返回确认文本；指令含 `save_note` 守则；笔记库出现 `source.kind="agent"` 条目并广播 `notes-changed` |
| ST-S01-03 | 禁用后无残留入口 | S01-AC-05 | 插件曾启用且有笔记 | 禁用插件 → 重载视图 | 顶栏/侧栏/快捷键无 notes 动作；视图不可达；数据目录保留完整 |
| ST-S01-04 | 重启恢复 | S01-AC-07 | 已有 3 条笔记 + 2 层文件夹 | 模拟后端重激活（重新激活同一数据目录） | 笔记与多级文件夹完整恢复；列表与树结构与重启前一致 |
| ST-S01-05 | 组织与检索端到端 | S01-AC-06 | 笔记库有多条不同来源笔记 | 新建父/子文件夹 → 归入笔记 → 树计数与按父文件夹筛选 → 搜索与来源筛选 → 选中空文件夹 → 选中子文件夹后删除其父文件夹（级联删除）→ 再次进入视图 | 树计数含子孙文件夹笔记且仅父节点显示展开箭头；新建子文件夹后父文件夹自动展开；按父文件夹过滤含子孙笔记；搜索与来源筛选准确；空文件夹显示「文件夹为空」且无清空筛选按钮；选中文件夹被级联删除后回落 All notes 且列表正常展示；删文件夹保留笔记为未归类；重入视图状态保持 |
| ST-S01-06 | 真实宿主后端契约端到端 | S01-AC-05、S01-AC-07 | 插件仓库可用；`buildNotesDist()` 返回的新鲜构建 dist | 在根 `tests/notes-plugin.test.ts` 中用真实 `createPluginHost` + `scripts/plugin-loader.cjs` 加载新鲜构建的 dist → 检查激活状态与 teacher/practice 贡献装配 → 经 `host.call` 读写/整理/导出 → 停用并重启宿主 | `host.list()` 状态为 `active`；`save_note`（含合法 `label`/schema）与指令正确装配；读写与事件通知正常；停用后贡献清零但数据保留，重启完整恢复 |
| ST-S01-07 | 真实宿主界面：撰写与保存 | S01-AC-06 | 在根 `tests/notes-plugin-ui.test.tsx` 中用真实 `createPluginUiStore` + `PluginUiHost` 挂载插件仓库的 `src/main.js` 并直连真实 `createBackend`（可注入写延迟与写失败） | 点击「New note」立即创建并聚焦文本区 → 输入含 Enter 换行的多行 Markdown → 验证默认标题自动补全（仅去除 Markdown 标题标记）、自动保存（`Unsaved → Saving… → Saved`）、`Ctrl/Cmd+S` 保存（标题框与预览态下同样被拦截，且按键前先制造未保存改动以证明保存由快捷键触发）→ 写入期间继续输入 → 保存失败后重试成功 → 输入含首尾空格的标题 → 正文与标题框分别改了又改回原样 → 无改动时按 `Ctrl/Cmd+S` 与点击「Save」→ 有未保存草稿时依次点击「New note」、触发 `new-note` 动作、点击树上的文件夹与「All notes」→ 注入保存失败后点击另一条笔记 → 点击列表行选中笔记 → 全新激活的实例不点「Edit」直接点击已有笔记、再点击已选中的笔记行 → 编辑较早创建的笔记并等待自动保存 → 新建后不输入直接离开、新建后输入内容再离开 → 切换预览经 `mountMarkdown` 渲染 → 外部 `notes-changed` 刷新 | 真实宿主组件零校验异常；Enter 正常换行；写入期间继续输入不误显 `Saved` 且新输入最终落库；保存失败保留内容并报 `role="alert"`，重试成功后提示清除；标题去首尾空白落库且回到 `Saved`、不再重复保存；离开当前笔记前旧草稿全部落库，保存失败时阻止切换并保留草稿；仍为空的笔记离开后被自动清理、已有内容的笔记离开后保留；选中笔记后焦点落在编辑区；全新激活的实例点击已有笔记后编辑区直接是 `<textarea>` 且已聚焦（无需先点「Edit」），点击已选中的笔记行后焦点回到编辑区；编辑较早创建的笔记并保存后该笔记移到列表首位（最近更新在前），保存后归属栏更新时间的 `title` 完整时间随之刷新；新建的笔记出现在列表首位；自动保存与手动保存均落库，标题框与预览态下 `Ctrl/Cmd+S` 均被拦截（`defaultPrevented`）且把按键前已有的未保存改动落库；正文或标题改回原样后不等待自动保存即回到 `Saved` 且不产生写入；无改动时手动保存被拦截但不发起写入、账本不追加行（更新时间不变）而标签为 `Saved`；重绘隔离成立；失败不丢字 |
| ST-S01-08 | 真实宿主界面：组织与检索 | S01-AC-06 | 真实宿主 UI 环境含多条不同来源笔记与多级文件夹 | 新建父/子文件夹（校验父级自动展开）→ 验证树计数含子孙与展开箭头策略 → 经详情区文件夹下拉归入笔记 → 搜索与来源筛选（含无匹配空态与清空按钮）→ 选中空文件夹 → 经文件夹行菜单重命名/删除文件夹（含选中子文件夹时级联删除父文件夹）→ 经列表行菜单重命名当前选中笔记后继续编辑并保存 → 经列表行菜单移动当前选中的笔记 → 经文件夹行菜单重命名当前笔记所属文件夹 → 静态检查样式表 | 树、行菜单图标按钮、对话框生命周期与重绘释放全部通过真实 `PluginUiHost` 校验；搜索与筛选准确；空文件夹显示「文件夹为空」且无清空筛选按钮；级联删除后回落 All notes 且列表正常展示；删文件夹后笔记归未归类；重命名后标题框同步为新标题，后续保存不改回旧标题；移动当前笔记后归属栏下拉立即显示新文件夹、更新时间同步；所属文件夹被重命名后下拉选项文本同步；归属数据未变化的刷新不重建归属栏控件；样式表含容器查询断点（窄容器两列折排与中容器三列比例轨道）、搜索框独占首行规则、时间列省略号规则与树行名称省略号规则；列表摘要不与标题重复（含正文以 Markdown 标题 `# ` 起头、标题由自动补全去掉标记的情形，此时摘要取下一个非空行） |
| ST-S01-09 | 真实宿主界面：捕获、AI 整理与导出 | S01-AC-01、S01-AC-03、S01-AC-04 | 真实宿主 UI 环境含会话快照与可切换 fake 推理后端 | 触发会话捕获（含选中文本优先、超长引文与无助手消息分支）校验溯源栏 → 触发 AI 整理校验「Refining…」防重入与 `mountMarkdown` 对照弹窗（Cancel 保原文、Apply 更新正文并同步编辑态）→ 切换不可用模型校验诚实报错且不改正文 → 触发导出校验路径、下载按钮与「Graph → Extract files…」引导 → 捕获对话框分别经「Save note」与「Save & open in Notes」保存 → 对会话来源笔记点击「Open session」（来源会话存在、已删除、草稿落库失败三种情形） | 捕获、整理对照、模型不可用报错与导出全流程在真实 `PluginUiHost` 下通过；溯源栏引文超过 160 字符截断展示且 `title` 属性含全文；对话框不展示内部消息 id；「Save note」落库并广播后关闭对话框、留在会话（未调用 `openView`）；「Save & open in Notes」落库并广播后调用 `openView('library')`，笔记库挂载后新笔记为选中、编辑态并聚焦；落库失败时对话框保留并显示错误、不跳转；「Open session」先把未保存草稿落库、再以来源会话 id 调用 `openSession`；来源会话已删除或草稿落库失败时不跳转并在归属栏给出 `role="alert"` 提示；手工笔记没有「Open session」按钮 |

### 三、覆盖对照

| 验收条件 | 覆盖用例 |
| --- | --- |
| S01-AC-01 会话中捕获 | UT-S01-01、UT-S01-09、ST-S01-01、ST-S01-09 |
| S01-AC-02 agent 代记 | UT-S01-06、ST-S01-02、ST-S01-06 |
| S01-AC-03 AI 整理 | UT-S01-08、ST-S01-09 |
| S01-AC-04 模型不可用 | UT-S01-07、ST-S01-09 |
| S01-AC-05 禁用无残留 | UT-S01-12、ST-S01-03、ST-S01-06 |
| S01-AC-06 组织与检索 | UT-S01-05、UT-S01-13、ST-S01-05、ST-S01-07、ST-S01-08 |
| S01-AC-07 持久与恢复 | UT-S01-02、UT-S01-03、UT-S01-04、UT-S01-11、ST-S01-04、ST-S01-06 |
