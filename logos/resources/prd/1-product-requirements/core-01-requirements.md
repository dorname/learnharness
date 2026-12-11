## LearnHarness 核心功能需求文档（新文件，整文档）

### LearnHarness 核心功能需求文档

> 最后更新：2026-12-11 ｜ 模块：core ｜ 状态：Notes 插件已迁出本仓库（变更 extract-notes-plugin），本文档只保留产品背景与已迁出场景的索引。
> 产品与系统现状参见逆向基线：`logos/resources/reference/core-system-map.md`、`core-scenario-candidates.md`。

#### 一、产品背景与目标

LearnHarness 是面向个人学习者的 AI 教学 agent 桌面应用（Measure → Plan → Teach → Practice + 持久知识图谱）。它的教学、练习与知识图谱能力由本仓库维护；社区插件（包括社区版 Notes）不在本仓库的源码范围内。

本仓库的需求文档只登记本仓库自己维护的能力。笔记能力（Notes 插件）曾以场景 S01、S02 登记在本仓库，自 2026-12-11 起迁出，由 [dorname/learnharness-note-plugin](https://github.com/dorname/learnharness-note-plugin) 独立维护；本仓库只保留与它联调所需的回归用例（见「二、已迁出场景总览」）。

#### 二、已迁出场景总览

下表两个场景的产品定义不再由本仓库维护，权威规格在插件仓库 [dorname/learnharness-note-plugin](https://github.com/dorname/learnharness-note-plugin) 的 `docs/specs/` 下（迁移于变更 extract-notes-plugin，取 2026-12-11 合并前的版本）。迁出时一并移走的还有：痛点 P01「学习过程无笔记出口」与 P02「上游发行版装不到 notes，发布靠手工」、S01-AC-01 ~ S01-AC-07 与 S02-AC-01 ~ S02-AC-08 共十五条验收条件、以及插件的技术约束、资源约束与「不做」清单。场景号 S01、S02 不复用；本仓库保留它们与全部用例 ID，作为联调回归的追溯锚。

| 编号 | 场景名称 | 迁出前的痛点 | 权威规格所在 | 本仓库保留的内容 |
|------|---------|---------|---------|--------|
| S01 | 笔记捕获与整理 | P01 | `docs/specs/requirements.md`、`docs/specs/feature-notes.md`、`docs/specs/test-cases-notes.md` | 联调回归：`logos/resources/test/core-S01-test-cases.md` |
| S02 | 笔记插件社区发布 | P02 | `docs/specs/requirements.md`、`docs/specs/feature-community-release.md`、`docs/specs/test-cases-community-release.md` | 联调回归：`logos/resources/test/core-S02-test-cases.md` |

联调回归回答同一个问题：插件仓库产出的包，能不能被当前版本的宿主加载、校验并经 Browse 装上。测试从插件仓库读取构建输入；插件仓库不在时整组跳过。定位方式与各用例的前置见两份测试用例文档。
