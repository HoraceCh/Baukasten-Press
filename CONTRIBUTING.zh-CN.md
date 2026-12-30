# 贡献与协作规范（Baukasten Press）

[English](CONTRIBUTING.md) · **简体中文**

## 分支模型、命名与发版标签规范

### 1. 分支模型（GitHub Flow）
- 仓库采用单长期主干 **`main`**，禁止任何人（包括维护者凭据下的本地 AI Agent）向 `main` 直接推送、强推或删除分支。
- 所有变更必须通过短期分支发起 Pull Request 合并至 `main`，并满足以下条件：
  - 仅允许 **Squash merge**，合并后自动删除源分支；
  - 必须通过 CI 检查 **`Unified validation`**（严格要求基于最新 `main`）；
  - 所有 PR 评审讨论串（review threads）必须先解决。
- 仓库已开启 **Auto-merge** 与 **Update branch**，评审完成后可直接启用自动合并。仅在 GitHub Actions 故障等极端情况下，仓库管理员可在 PR 页面手动绕过合并，仍不允许直接推送到 `main`。

### 2. 短期分支命名规范
- 格式统一为 `<type>/<short-desc>` 或 `<type>/<issue-id>-<short-desc>`（例如 `fix/bap-115-secret-scan`），**全小写、连字符分隔**。
- GitHub Ruleset（`branch-naming`）仅允许以下分支前缀创建：
  - `feat/*`：新功能
  - `fix/*`：缺陷修复
  - `refactor/*`：重构
  - `perf/*`：性能优化
  - `docs/*`：文档变更
  - `test/*`：测试补充
  - `chore/*`：工程配置与杂项维护
  - `exp/*`：探索/实验分支（**永不合并到 `main`**）
  - `dependabot/**`、`renovate/**`：依赖自动更新机器人分支
- **规则边界说明**：GitHub Rulesets 基于 `fnmatch` 匹配，仅能在服务端强制校验上述前缀，无法自动校验“全小写/连字符”格式，也无法在服务端按源分支阻断 `exp/*` 创建 PR；这两项约束需在本地开发与 PR 审查阶段自觉遵守。

### 3. 发版标签保护（Obsidian 社区插件语义化版本）
- 正式版本标签遵循无 `v` 前缀语义化版本格式（如 `0.3.2`），由 `refs/tags/[0-9]*.[0-9]*.[0-9]*` 两条独立 Ruleset 保护：
  - **`restrict-release-tag-creation`**：仅仓库管理员可创建正式版本标签；
  - **`protect-release-tags-immutable`**：所有正式版本标签创建后**永久不可修改、不可强推、不可删除**（无人可绕过），以保障已发布版本与构建溯源证明（attestation）的完整性。
- 推送版本标签后，在 GitHub Actions 手动触发 **Prepare draft release** 工作流生成草稿 Release，确认校验和与产物无误后再正式发布。
