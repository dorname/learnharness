## MODIFIED — S01 笔记插件（notes）功能规格

> 模块：core ｜ 场景：S01 ｜ 状态：已迁出本仓库（变更 extract-notes-plugin，2026-12-11）。
> 本仓库不再维护 Notes 插件的源码与设计，本文档只留索引。

S01「笔记捕获与整理」的功能规格随插件迁出，权威版本在插件仓库 [dorname/learnharness-note-plugin](https://github.com/dorname/learnharness-note-plugin)：

- `README.md` — 面向使用者的功能说明（应用内目录详情页展示的也是这一份）；
- `DEVELOPMENT.md` — 开发说明（插件 ID、宿主要求、构建、测试、数据布局）；
- `docs/specs/feature-notes.md` — 迁移时的功能规格副本，章节与本规格迁出前一致（功能定位与边界、笔记库视图、多入口捕获、agent 代记、单次 AI 整理、数据模型与持久化、禁用语义）。

迁出后的差异只有两点：插件以社区 ID `notes-community` 从社区插件目录安装，数据目录是 `<learning data>/plugins/notes-community/data/`；构建、测试与发布命令都在插件仓库里。本仓库保留的联调回归见 `logos/resources/test/core-S01-test-cases.md`。
