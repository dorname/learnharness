## S01 笔记捕获与整理 — 测试用例（新文件，整文档）

### S01 笔记捕获与整理 — 测试用例

> 模块：core ｜ 场景：S01 ｜ 需求追溯：`core-01-requirements.md`（S01-AC-01 ~ S01-AC-07）
> 实现风格：遵循宿主测试惯例（node:test + 注入 fake 引擎/端口/传输，`tests/` 目录；插件侧测试布局仿 `plugins/drawing-pad/tests/`）。
> 所有测试代码必须包含 OpenLogos reporter（结果写 `logos/resources/verify/test-results.jsonl`，见 `logos/spec/test-results.md`）。

#### 一、单元测试用例（UT）

| ID | 名称 | 追溯 | 前置 | 步骤 | 预期 |
| --- | --- | --- | --- | --- | --- |
| UT-S01-01 | 创建笔记写入账本 | S01-AC-01 | data 目录为空 | 调 `ctx.handle("notes.create")` 传合法 title/body | notes.jsonl 追加一行完整 note（id/title/body/created_at=updated_at/source.kind），返回 id |
| UT-S01-02 | 账本读时合并与坏行容错 | S01-AC-07 | notes.jsonl 含同 id 两行（旧/新）+ 一行损坏 JSON | 调 `notes.list` | 损坏行跳过；同 id 返回最新行内容，无重复条目 |
| UT-S01-03 | 原子写无半写状态 | S01-AC-07 | 注入写中途失败（模拟 rename 前 crash） | 触发 create 后重读目录 | 无 `.tmp` 残留；既有数据完整；重试 create 成功 |
| UT-S01-04 | 删除走 tombstone | S01-AC-07 | 已存在笔记 1 条 | 调 `notes.delete(id)` 再 `notes.list` | 账本追加 `{id, deleted:true}` 行；list 不含该笔记；再次 delete 同 id 幂等 |
| UT-S01-05 | 文件夹创建与笔记归入 | S01-AC-06 | 无文件夹 | `folders.create` → `notes.update(note, folder_id)` | folders.json 原子更新；笔记 folder_id 生效；list 按文件夹过滤正确 |
| UT-S01-06 | save_note 工具参数校验 | S01-AC-02 | agent 工具 handler 就绪 | 分别传空 title / body 超 50,000 字符 / 合法参数 | 非法参数返回可纠正错误（不落库）；合法参数落库且 `source.kind="agent"`、sessionId 来自注入上下文而非模型申报 |
| UT-S01-07 | AI 整理模型不可用 | S01-AC-04 | 注入准入失败 fake（链路解析为空） | 调 `notes.refine(id)` | 返回宿主语义的诚实不可用错误；笔记正文与 updated_at 不变 |
| UT-S01-08 | AI 整理确认后应用 | S01-AC-03 | 注入 fake 引擎返回整理文本 | `notes.refine(id)` → 确认 apply | 正文替换为整理结果，updated_at 前移；确认前（预览阶段）正文不变 |
| UT-S01-09 | 溯源字段生成 | S01-AC-01 | 会话快照 fixture（含 session_title/message_id/选中文本） | 经捕获 handler 创建笔记 | `source = {kind:"session", session_id, message_id, session_title, captured_text}` 字段完整 |
| UT-S01-10 | 导出 md 格式 | §六 | 笔记含溯源 | 调 `notes.export(id)` | 产出 Markdown：frontmatter 含 source 字段与导出时间 + 正文原样 |
| UT-S01-11 | 中止协作检查 | S01-AC-07 | `ctx.signal` 已 aborted | 触发涉及 await 的写操作 | 操作在副作用前停止，无部分写入 |

#### 二、场景测试用例（ST）

| ID | 名称 | 追溯 | 前置 | 步骤 | 预期 |
| --- | --- | --- | --- | --- | --- |
| ST-S01-01 | 会话顶栏捕获端到端 | S01-AC-01 | 插件启用；教学会话视图 fixture 就绪 | 点击顶栏「存笔记」→ 对话框预填摘录与溯源 → 确认 | 笔记落库；笔记库列表立即可见该条目（标题+来源徽标 session） |
| ST-S01-02 | agent 代记端到端 | S01-AC-02 | 插件启用；teacher agent fixture（含注入 fake 引擎） | 发送「把这一步的推导记到笔记里」 | teacher 调 save_note；会话消息出现工具确认；笔记库出现 `source.kind="agent"` 条目 |
| ST-S01-03 | 禁用后无残留入口 | S01-AC-05 | 插件曾启用且有笔记 | 禁用插件 → 重载视图 | 顶栏/侧栏/快捷键无 notes 动作；视图不可达；数据目录保留完整 |
| ST-S01-04 | 重启恢复 | S01-AC-07 | 已有 3 条笔记 + 2 层文件夹 | 模拟后端重激活（重新 activate） | 笔记与文件夹完整恢复；列表/树与重启前一致 |
| ST-S01-05 | 组织与检索端到端 | S01-AC-06 | 笔记库有多条笔记 | 新建文件夹 → 归入 2 条 → 树视图断言 | 树即时更新；按文件夹过滤正确；再次进入视图状态保持 |

#### 三、覆盖对照

| 验收条件 | 覆盖用例 |
| --- | --- |
| S01-AC-01 会话中捕获 | UT-S01-01、UT-S01-09、ST-S01-01 |
| S01-AC-02 agent 代记 | UT-S01-06、ST-S01-02 |
| S01-AC-03 AI 整理 | UT-S01-08 |
| S01-AC-04 模型不可用 | UT-S01-07 |
| S01-AC-05 禁用无残留 | ST-S01-03 |
| S01-AC-06 组织与检索 | UT-S01-05、ST-S01-05 |
| S01-AC-07 持久与恢复 | UT-S01-02、UT-S01-03、UT-S01-04、UT-S01-11、ST-S01-04 |
