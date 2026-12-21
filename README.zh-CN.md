# pi-git-extension

[![npm](https://img.shields.io/npm/v/pi-git-extension?style=flat-square)](https://www.npmjs.com/package/pi-git-extension)
[![Pi](https://img.shields.io/badge/Pi-1.10.0-555?style=flat-square)](https://pi.dev/)

[English](README.md) · 简体中文

在 Pi 里用 `/commit`、`/push` 和 `/pr` 提交改动、推送分支并创建 GitHub PR。文件清单、提交信息和操作结果都显示在浮窗里，不占用主对话。

## 快速上手

安装好 [Pi](https://pi.dev/) 和 Git 后，在终端运行：

```sh
pi install npm:pi-git-extension
```

在有改动尚未提交的仓库中重启 Pi。如果只想试用一次，可以跳过安装，直接运行 `pi -e npm:pi-git-extension`。

<details>
<summary>仅在当前项目安装、从 GitHub 安装或加载本地源码</summary>

Pi 默认将扩展安装到用户环境。若只想在当前项目中使用，请在目标仓库中运行：

```sh
pi install npm:pi-git-extension -l
```

Pi 只在你信任该项目后才会读取 `.pi/settings.json` 中的包配置。也可以从 GitHub 安装，或直接从本地源码目录加载：

```sh
pi install git:github.com/gxcuit/pi-git-extension
```

```sh
pi install /path/to/pi-git-extension
```

运行 `pi list` 查看已安装的包。若只想临时测试本地源码，在目标项目中运行 `pi -e /path/to/pi-git-extension` 即可。
</details>

### 从提交改动到创建 PR

假设你在 `fix/empty-input` 分支上修好了一个问题，准备向 `main` 发起 PR。在 **Pi 输入框**中依次执行以下命令：

| 命令 | 确认前要核对什么？ |
| --- | --- |
| `/commit fix: handle empty input` | 核对分支、文件和提交信息。只输入 `/commit` 时，可以手写提交信息或编辑 AI 草稿。 |
| `/push` | 确认目标是 `origin/fix/empty-input`。推送时会设置上游分支，不会强制推送。 |
| `/pr main` | 编辑标题和描述，确认后创建 PR。标题默认取自最近一次提交。省略 `main` 时，扩展会询问目标分支。 |

使用 `/pr` 前，请安装 [GitHub CLI](https://cli.github.com/) 并运行 `gh auth login`。`origin` 的拉取和推送地址必须相同，且为 GitHub.com 的 HTTPS 或 SSH 地址。远端分支须与本地分支同名，并指向同一次提交。`/pr` 不会代你推送或合并。

> [!TIP]
> 用 ↑/↓ 选择，`Enter` 确定，`Esc` 取消或关闭结果。用 `Page Up` / `Page Down` 翻页，按 `Shift+Enter` 或 `Ctrl+J` 换行。

## 选择要提交的改动

在具名分支上，`/commit` 优先使用暂存区，已经暂存的改动都会提交。如果你只想提交这次修复，其他修改留到以后，可以先在终端运行 `git add -p` 逐块选择，再回到 Pi 运行 `/commit`。

如果暂存区为空，Pi 会显示文件总数，清单最多预览 40 行或 3,000 个字符。确认后会在**整个仓库**执行 `git add -A`，包括未跟踪且未被 Git 忽略的文件。如果预览不完整，可以取消并运行 `git status -uall` 查看完整清单。

> [!IMPORTANT]
> 暂存和提交是两个独立步骤。取消提交不会撤销暂存。

### Agent 运行结束后自动提交

每次加载扩展时，自动提交都**默认关闭**。在交互终端输入 `/git-auto` 开启，再输入一次即可关闭。Agent 完成一轮任务后，如果有新改动，Pi 会用当前 AI 模型生成提交信息，暂存相关文件并提交到本地，全程无需确认。模型无法生成提交信息时，会使用通用信息。界面只显示结果：提交哈希和标题，或失败原因。不会自动推送。

扩展会对比运行前后的 Git 状态和文件元数据。未被 Git 忽略的新文件也会纳入提交，运行期间其他程序写入的改动也可能被纳入。其他文件里已有的未暂存改动会保留。如果运行前已有暂存改动，或原本已修改的文件再次发生变化，请检查后手动运行 `/commit`。运行中止或没有改动时不会提交。Git 提交钩子和签名照常生效；如果暂存后提交被 Git 拒绝，文件可能仍留在暂存区。

RPC 模式使用宿主提供的对话框，只支持手动命令。print 和 JSON 模式不执行 Git 操作。

## 连接远端仓库

在项目根目录运行 `/init`，检查现有的 `origin` 或输入新地址。如果本地还没有 Git 仓库，Pi 会提示你初始化。远端仓库需要事先创建。

<details>
<summary>地址示例、权限检查与 HTTPS / SSH 认证</summary>

```text
/init https://github.com/org/repo.git
/init git@github.com:org/repo.git
/init ssh://git@git.example.com:2222/org/repo.git
```

新仓库使用 `main`，已有仓库保留当前分支。修改 `origin` 前，扩展会运行 `git ls-remote` 检查读取权限，再模拟推送。若项目还没有提交，扩展会用临时仓库做推送检查。整个过程不会实际推送、拉取、合并，也不会在项目中创建提交。即使检查通过，分支保护规则仍可能拒绝实际推送。

- **HTTPS**：Git 先尝试已有凭据。在 Pi 交互终端中，可以通过终端或凭据管理器重试。GitHub 使用个人访问令牌代替账户密码。使用 RPC 时，请先在 Pi 外完成认证。
- **SSH**：请先在终端核验主机指纹，用 `ssh-add` 加载有口令的密钥。检查失败时，可以指定私钥**路径**（如 `~/.ssh/id_ed25519`）重试。成功后，扩展会将 `core.sshCommand` 写入当前仓库的本地配置，对该仓库所有 SSH 远端生效。

检查失败或中途取消时，`origin` 保持不变，已完成的 `git init` 也会保留。多个远端地址、独立推送地址或 URL 重写请在终端中配置。

</details>

## 哪些信息会发给模型？

扩展不向模型注册工具。以下两种情况会单独请求 Pi 当前使用的模型，服务商可能对每次请求收费。

| 触发条件 | 发送给模型的内容 |
| --- | --- |
| 你在 `/commit` 中选择 AI 起草，或 Pi 准备自动提交 | 最近一条用户请求的前 1,200 个字符、最近一条助手回复的末 6 行（最多 1,000 个字符），以及本次拟提交的改动类型和文件路径（前 1,600 个字符）。不发送 diff 正文、工具结果或思考内容。 |
| Git 或 GitHub CLI 命令意外失败 | 命令名称、退出状态、本地提示，以及当前允许的修复操作名称（如有）。不发送原始输出、参数、提交内容或对话历史。扩展最多会询问一次是否补充信息，你可以跳过。 |

> [!WARNING]
> 手写提交信息只会跳过 AI 起草。模型可用时，命令出错仍可能触发自动诊断。敏感信息过滤可能有遗漏。不要把凭据粘贴到 Pi、URL 或命令参数中，补充诊断信息时也不要提供原始日志或仓库地址。

## 语言与排错

启动 Pi 时设置 `PI_GIT_LOCALE`，即可选择对话框和诊断提示的语言：

```sh
PI_GIT_LOCALE=en pi
PI_GIT_LOCALE=zh-CN pi
```

若未设置或值不受支持，扩展会依次查看 `LC_ALL`、`LC_MESSAGES`、`LANG`，取第一个非空值。所有中文区域设置（如 `zh_CN.UTF-8`）均使用简体中文，其他不支持的语言回退到英文。AI 起草提交信息时优先使用最近一条用户请求的语言，无法判断时使用扩展界面语言。

<details>
<summary>常见问题</summary>

手动运行 `/commit` 或 `/push` 时，如果 Git 命令失败，Pi 会自动请模型诊断。模型只能选择扩展允许的内置操作，不能执行命令。对于已确认的操作，Pi **最多重试一次**。重试前会重新核对分支和 HEAD，提交时还会核对暂存内容，推送时则核对目标地址。

- **缺少 Git 提交身份**：填写并确认姓名和邮箱后，仅保存到当前仓库。确认框会说明保存后是否重试提交。扩展不会把这两项信息发给诊断模型。
- **未配置 origin**：Pi 可以打开 `/init` 的检查流程，由你填写并确认远端地址。实际推送前还需单独确认。
- **暂存区被临时锁定或连接失败**：Pi 可以稍等片刻再试。扩展不会删除锁文件、跳过提交钩子、变基或强制推送。遇到冲突、远端拒绝推送或未知错误时，只提供建议。
- **模型不可用**：请根据本地提示排查。每次诊断请求最多等待 20 秒。没有有效的模型决策时不会自动重试。
- **操作中断或超时**：重试前先用 `git status` 检查本地状态，或查看远端分支、GitHub PR 列表，确认操作是否已经完成。

</details>

## 开发

使用 Node.js 22.19.0 或更高版本，在扩展源码目录中运行：

```sh
npm ci
npm run check
npm test
npm pack --dry-run
pi -e ./index.ts
```

测试使用临时仓库和本地裸仓库作为远端，模拟模型和 GitHub 交互，不会向外部仓库发布内容。

### 发布到 npm

每次推送到 `main` 都会触发 [publish.yml](.github/workflows/publish.yml)，包括只修改文档的推送。检查通过后，GitHub Actions 会将 npm 上 `latest` 的补丁版本号加一（例如从 `0.1.1` 升至 `0.1.2`）并发布。版本号只在运行工作流的临时目录中修改，不会写回仓库。如果最新版本已包含该提交，重新运行工作流时会跳过发布。

首次配置时，在 npm 的 `pi-git-extension` 包页面打开 **Settings → Trusted publishing**，添加 **GitHub Actions**。所有者填 `gxcuit`，仓库名填 `pi-git-extension`，工作流文件名填 `publish.yml`。环境名留空，允许 `npm publish`，无需配置 npm 令牌。

## 致谢

感谢 [LINUX DO](https://linux.do/) 社区的朋友们分享技术心得与实践经验。
