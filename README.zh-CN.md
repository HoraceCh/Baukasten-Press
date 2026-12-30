<div align="center">

# Baukasten Press

**发布前先审阅，保持你的 Obsidian 源笔记原封不动。**

将选定的 Obsidian 笔记、博客文章与图片转换为受控的公开副本，发布至托管在 GitHub 上的 Astro 仓库。

[![Release](https://img.shields.io/github/v/release/HoraceCh/Baukasten-Press?label=release)](https://github.com/HoraceCh/Baukasten-Press/releases/latest)
[![Obsidian](https://img.shields.io/badge/Obsidian-%E2%89%A51.11.5-7C3AED?logo=obsidian&logoColor=white)](https://community.obsidian.md/plugins/baukasten-press)
[![Platform](https://img.shields.io/badge/platform-Windows%20Desktop-0078D4)](docs/STATUS.md)
[![PR validation](https://github.com/HoraceCh/Baukasten-Press/actions/workflows/pr-validation.yml/badge.svg)](https://github.com/HoraceCh/Baukasten-Press/actions/workflows/pr-validation.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-lightgrey)](LICENSE)

[English](README.md) · **简体中文**

[安装](#安装) · [工作流程](#工作流程) · [核心保障](#核心保障) · [安全与隐私](SECURITY.md) · [状态与限制](docs/STATUS.md)

</div>

<p align="center">
  <img src="docs/showcase/hero-light.png" alt="左侧为 Obsidian 源笔记，右侧为处于 Ready for confirmation 状态的 Baukasten Press 发布工作区，展示发布流程步骤、只读源快照以及已重写资源路径的 Astro Markdown 公开副本" width="100%" />
</p>

<p align="center"><sub>源 Markdown 笔记与处于 <em>Ready for confirmation</em> 状态的 Baukasten Press 发布工作区并排展示，呈现发布流程步骤、只读源快照以及已重写资源路径的 Astro Markdown 公开副本。</sub></p>

**需要 GitHub 账号**、目标 Astro 仓库的写入权限，以及 Obsidian 桌面端 `1.11.5+`。目前仅在 Windows 桌面端完成验证；macOS 与 Linux 尚未验证；不支持移动端（`isDesktopOnly: true`）。请为每个发布索引仅使用一台设备，避免多端并发同步或同时编辑插件数据。

## 核心保障

| 保障项 | 实际含义 |
| --- | --- |
| **源笔记严格只读** | 插件绝不修改你的源笔记或插件目录之外的任何 Vault 文件夹；本地写入仅限于 `<configDir>/plugins/baukasten-press/`。 |
| **每次写入前先预览并确认** | 先审阅派生的 Markdown、frontmatter、解析后的链接、图片与差异；只有在你显式确认绑定了目标、仓库可见性与快照哈希的一次性会话后才会执行写入。 |
| **上传前本地安全与仓库可见性检查** | 首次远程写入前，插件会在本地检查最终要上传的 Markdown 正文、frontmatter、文件名与图片替代文本：明确可识别的凭据与私钥材料会被直接阻止（且绝不回显凭据原文）；本机绝对路径、内网地址、邮箱、密码赋值以及 `draft: true` / `publish: false` / `private: true` 标记须逐条显式确认。确认页显示目标仓库实际可见性（公开、私有、内部或不可用），并在公开仓库中明确提示创建 PR 后内容即公开。规则检查不能保证发现全部私密内容，仍需人工预览。 |
| **图片隐私元数据剥离** | 上传前移除 JPEG 的 EXIF/GPS/XMP/IPTC/注释段以及 PNG 的 `tEXt`/`iTXt`/`zTXt`/`tIME`/`eXIf`/`dSIG` 数据块。标准方向图片（`EXIF orientation === 1`）执行无损剥离，不重新编码像素（保留 ICC 色彩配置文件）；带旋转方向的图片（`EXIF orientation !== 1`）会通过 Canvas 旋转至正向并重新编码为 sRGB（JPEG 质量 `0.85`；不保留原始 ICC 色彩配置文件，并显示明确的预检提示）。 |
| **未发布双链拦截与批量解析** | 未发布的 `[[wikilinks]]` 会阻止准备流程，直至你逐条显式选择隐藏（redact）或渲染为纯文本，单篇与批量发布均受保护。 |
| **按站点配置隔离 PAT** | 每个站点配置（site profile）将自己的 fine-grained PAT 独立保存在 Obsidian `SecretStorage` 中，绝不写入 `data.json`，保存后不再回显，复制配置时也不会复制令牌。 |
| **断线对账，拒绝静默重试** | 超时或断线后，先与 GitHub 对账挂起操作状态，再决定是否重试，避免盲目重复提交。 |

## 安装

### 1. Obsidian 社区插件（推荐）

打开 [Obsidian 社区插件目录中的 Baukasten Press 页面](https://community.obsidian.md/plugins/baukasten-press)，或在 Obsidian 中进入 **Settings → Community plugins → Browse**（设置 → 第三方插件 → 浏览），搜索 **Baukasten Press**，安装并启用。请仅启用你信任的插件。

### 2. 手动安装

1. 从同一个 [GitHub Release](https://github.com/HoraceCh/Baukasten-Press/releases/latest) 下载 **`main.js`**、**`manifest.json`** 与 **`styles.css`**。
2. 将这三个文件直接放入 `<vault>/.obsidian/plugins/baukasten-press/`（如使用自定义配置目录，请替换 `.obsidian`）。
3. 重载 Obsidian，并在 **Settings → Community plugins** 中启用 **Baukasten Press**。

如需在安装前校验 SHA-256 摘要与 GitHub Artifact Attestations，请参阅 [SECURITY.md](SECURITY.md)。

## 工作流程

### 1. 配置站点与 fine-grained PAT

打开 **Settings → Baukasten Press**，配置站点档案：仓库 owner 与名称、分支、内容与媒体目录，以及交付模式（直接提交或发起 Pull Request）。首次试用建议使用临时测试 Vault 与测试仓库，并保存具备下述最小权限的 fine-grained GitHub 令牌。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/showcase/settings-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/showcase/settings-light.png" />
  <img src="docs/showcase/settings-light.png" alt="Baukasten Press 站点配置设置页，展示仓库信息、目录路径、交付模式与按站点隔离的令牌存储" width="100%" />
</picture>

### 2. 准备单篇或批量发布

保存笔记后，运行 **Prepare current note for publication** 或 **Batch publish notes...**，仅勾选你打算公开的笔记或文章。仔细审阅生成的公开 Markdown、frontmatter、解析后的链接、图片文件与差异对比。请先移除私密元数据——仅重命名字段并不会隐藏其值。即使已剥离二进制元数据，也请检查图片可见内容、文件名与链接文本。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/showcase/batch-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/showcase/batch-light.png" />
  <img src="docs/showcase/batch-light.png" alt="Baukasten Press 批量发布准备界面，展示待发布笔记列表、双链处理与媒体检查" width="100%" />
</picture>

### 3. 核对并显式确认

核对当前站点配置、目标仓库、分支、新增内容以及任何覆盖或删除操作。确认前取消即可避免发布；仅在预览完全正确时点击确认。未被选中的笔记不会作为文档上传，但已复制到选中笔记中的正文与关联图片可能会公开（包括在 Pull Request 与 Git 历史中）。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/showcase/confirm-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/showcase/confirm-light.png" />
  <img src="docs/showcase/confirm-light.png" alt="Baukasten Press 发布确认摘要弹窗，明确列出目标仓库、分支、交付模式与待变更文件" width="100%" />
</picture>

你可以在 **Open publishing workspace** 中查看生成的 commit、pull request 及近期记录。提交成功仅确认 GitHub 仓库状态，并不证明线上站点已完成部署。若遇到重复 slug 或媒体路径冲突，请先修复后再重新准备。权限报错时，请检查仓库访问权限并更换过期令牌。若遇超时或断线，请先重新连接并对账挂起操作，再决定是否重试——关闭 Obsidian 无法撤销已提交的写入。

## GitHub 令牌权限、安全与隐私

- **Fine-grained Personal Access Token（`github_pat_...`）**：将令牌严格限定在目标仓库。输入校验会拒绝控制字符、空白字符与 `Bearer` 前缀；若 GitHub 响应包含禁止的 OAuth scope（`workflow`、`delete_repo`、`site_admin` 或 `admin:*`），请求将 fail closed 中止。
- **最小仓库权限**：
  - `Contents: Read and write`：读取仓库目录树与文件，并写入 blob、tree、commit 与分支。
  - `Pull requests: Read and write`：仅在使用 Pull Request 模式时需要。
  - **Delivery & live truth** 检查的可选只读权限：`Checks: Read`、`Commit statuses: Read` 与 `Deployments: Read`（详见 [GitHub Pages 发布信标指南](docs/guides/GITHUB_PAGES_RELEASE_BEACON.md)）。
- 插件不申请 `workflow` 权限，也不读取或修改工作流文件内容（仓库目录树元数据中可能出现工作流文件路径）。
- **按站点隔离的密钥存储**：令牌按站点档案独立存储在 Obsidian `SecretStorage`（API v1.11.4+），绝不写入 `data.json`，保存后不再明文展示，复制配置时也不会复制。旧版 v3 令牌仅在写入新槽位并完成回读校验后才会清除旧槽位。
- **零遥测与严格出站限制**：无遥测、无分析、无崩溃上报，也无未经触发的后台网络请求。API 出站流量严格限定于 `https://api.github.com`（`src/contracts/github-http-transport-core.ts`）；另提供可选、需手动配置的无鉴权只读 `GET` GitHub Pages 发布信标（响应上限 16 KiB，不发送 PAT 或任何鉴权头；关于 Obsidian `requestUrl` 透明重定向的平台限制，请参阅 [docs/PRIVACY.md](docs/PRIVACY.md)）。
- **本地写入边界**：源笔记始终只读；本地写入严格限于 `<configDir>/plugins/baukasten-press/`（`data.json`、`publication-index.json` 与 `publication-index.json.bak`）。

漏洞上报与发布产物验证请参阅 [SECURITY.md](SECURITY.md)；完整网络与本地存储说明请参阅 [docs/PRIVACY.md](docs/PRIVACY.md)。

## 当前状态与限制

- **Windows 桌面端已验证**：已在 Obsidian `1.16.2`（installer `1.15.1`）上完成 BRAT 安装、`0.3.2` 全新正式安装、Direct / PR / Batch 发布、冲突与迁移防护、EXIF 剥离、挂起对账、浅色/深色 `570px` 窄面板布局、回滚与升级（`0.3.2 ↔ 0.3.1`）、令牌清理与卸载验证。
- **macOS 与 Linux 桌面端尚未验证**（最低支持 Obsidian `1.11.5`）；**不支持移动端**（`isDesktopOnly: true`）。
- **单机索引边界**：请避免多台设备并发同步或同时编辑活动中的 `data.json` / `publication-index.json`。
- **专注 Astro 仓库**：路径推导与内容管线面向托管于 GitHub 的 Astro 仓库。commit 或 PR 仅确认 GitHub 状态，线上部署核验需配合可选的 [GitHub Pages 发布信标](docs/guides/GITHUB_PAGES_RELEASE_BEACON.md)。

完整矩阵与说明请参阅 [docs/STATUS.md](docs/STATUS.md)。

## 升级、撤销令牌与卸载

手动升级时，请先禁用插件，备份其设置与发布索引，仅替换三个发布文件（`main.js`、`manifest.json`、`styles.css`），然后重载并启用。`0.3.2` 与 `0.3.1` 使用相同的数据结构；若从更旧版本升级，请按 **Upgrade settings to v4** 提示操作。遇到更新或无法读取的数据文件时，请保留以备恢复。

卸载前，请对每个站点配置执行 **Clear stored token**，并单独前往 GitHub 的 **Settings → Developer settings → Personal access tokens → Fine-grained tokens** 撤销令牌。Obsidian [SecretStorage](https://docs.obsidian.md/plugins/guides/secret-storage) 使用具名 Vault 密钥，同库的其他插件可能按名称读取它们。仅删除插件文件无法撤销 GitHub 上的访问权限。

在 **Community plugins** 中禁用并卸载插件。卸载后请检查插件目录与手动备份中是否仍留有设置、路径、历史与恢复文件；在挂起操作状态核实前，请保留恢复数据。卸载不会删除你的源笔记、GitHub 提交、Pull Request 或已发布的公开副本。

## 开发

### 源码结构

- `src/main.ts`：Obsidian 插件入口，负责注册命令、设置页、工作区视图、当前笔记同步与笔记重命名索引更新。
- `src/domain/`：纯值类型品牌、`computeLineDiff`、Astro 路径推导（`astro-paths.ts`）与严格 PNG/JPEG 二进制解析器（`png-chunks.ts`）。
- `src/contracts/`：`v422-security.ts`、`site-profile.ts`、`publication-index.ts`、`git-provider.ts`、`github-http-transport-core.ts`、`deployment-verification.ts` 与 `release-beacon-transport-core.ts`。
- `src/application/`：`ports.ts`、`content-pipeline.ts`、`media-pipeline.ts`、`site-profile-service.ts`、`publication-index-service.ts` 与 `publish-workflow.ts`。
- `src/adapters/`：`github/github-provider.ts` 与 `obsidian/*`（`vault-intake-adapter.ts`、`plugin-data-store.ts`、`config-dir-index-store.ts`、`obsidian-http-transport.ts`、`obsidian-release-beacon-transport.ts`、`obsidian-canvas-rotator.ts`、`obsidian-yaml-codec.ts`）。
- `src/ui/`：`workspace-view.ts`、`settings-tab.ts` 与 `modals.ts`。
- `styles.css`：限定于 `.baukasten-press` 作用域的 Obsidian 语义化样式与响应式规则。
- 规范文档：[`docs/design/UI_DESIGN.md`](docs/design/UI_DESIGN.md)、[`docs/TEST_STRATEGY.md`](docs/TEST_STRATEGY.md)、[`docs/FOUNDATION_ARCHITECTURE.md`](docs/FOUNDATION_ARCHITECTURE.md)、[`docs/ADAPTIVE_AGENT_GOVERNANCE.md`](docs/ADAPTIVE_AGENT_GOVERNANCE.md)、[`docs/AGENT_ROUTING.md`](docs/AGENT_ROUTING.md) 与 [`docs/LAUNCH_2.md`](docs/LAUNCH_2.md)。

### UI 基线

所有 Baukasten Press 界面遵循 [`docs/design/UI_DESIGN.md`](docs/design/UI_DESIGN.md)：紧凑间距、发丝线结构、克制的表面层次、显式发布状态与极简动效。配色、字体、焦点与对比度均继承 Obsidian 语义变量，所有样式严格限定在 `.baukasten-press` 下，以兼容浅色、深色与社区主题、键盘导航、减弱动效及强制颜色模式。

### 工具链与常用命令

- 项目使用 [mise](https://mise.jdx.dev/) 解析本地工具链。Windows 可通过 Scoop 或 WinGet 安装；Linux / WSL 使用 `mise.run`；macOS 使用 `mise.run` 或 Homebrew。在仓库根目录运行 `mise --version`、`mise install` 与 `mise config` 核实当前配置；Shell 激活为可选项。
- `npm` 的 `devEngines` 在工具链版本漂移时仅发出警告，方便社区构建检查；仓库校验脚本强制要求锁定版本（Node.js `24.14.1` 与 npm `11.19.1`）。详见 [发布与回滚记录](docs/LAUNCH_2.md)。
- `mise.local.toml` 与 `mise.local.lock` 仅可保存本地解析器状态并被 Git 忽略。允许并存全局 Node.js/npm，但本地、上级或全局 mise 覆盖不得更改受跟踪的版本锁定。

```sh
mise exec -- npm ci
mise exec -- npm run validate
mise exec -- npm run dev
mise exec -- npm run typecheck
mise exec -- npm run lint
mise exec -- npm run build
```

`npm run dev` 会监听 `src/main.ts` 并生成 `main.js`；`npm run build` 会执行类型检查并输出压缩后的生产包（`main.js` 被 Git 忽略）。`npm run validate:skills` 用于校验受治理的项目级技能注册表。

若系统 npm 缓存目录不可写，可传入 `--cache .npm-cache`（该目录已被 Git 忽略）。进行隔离手动测试时，将 `manifest.json`、`main.js` 与 `styles.css` 复制到临时测试 Vault 的 `.obsidian/plugins/baukasten-press/` 目录；切勿将个人生产 Vault 用作开发测试库。

## 许可证

请参阅[随附第三方许可声明](THIRD_PARTY_NOTICES.md)（亦已内嵌于 `main.js`）。

本项目基于 [Apache License 2.0](LICENSE) 许可发布。
