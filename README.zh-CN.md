# pi-git-extension

[English](README.md) · 简体中文

面向 Pi 1.10.0 的 Git 扩展。使用斜杠命令和 UI，不注册模型工具，不向主对话追加消息。

## 安装

需要 Git。创建 PR 还需安装 GitHub CLI，并运行 `gh auth login` 登录。

发布到 npm 后，可以这样安装：

```sh
pi install npm:pi-git-extension
```

也可以直接从 GitHub 安装：

```sh
pi install git:github.com/gxcuit/pi-git-extension
```

默认写入 Pi 的用户设置。两种安装来源均可加 `-l`，只在目标项目中安装。例如，在目标仓库中运行：

```sh
pi install git:github.com/gxcuit/pi-git-extension -l
```

项目级安装会写入 `.pi/settings.json`，Pi 只在你信任该项目后才加载扩展。如果已经把扩展克隆到本地，也可以从本地目录安装：

```sh
pi install /path/to/pi-git-extension
```

将示例路径换成实际目录。Pi 会从原目录加载扩展，不会复制一份。安装后，在要使用扩展的仓库中重启 Pi。可用 `pi list` 查看已安装的包。

### 临时试用

进入要使用扩展的仓库，只为本次运行加载扩展：

```sh
pi -e /path/to/pi-git-extension
```

## 使用

| 命令 | 行为 |
| --- | --- |
| `/init [URL]` | 初始化本地 Git 仓库，验证并配置 origin；省略 URL 时交互输入或检查现有远端 |
| `/commit` | 选择 AI 生成或手写，编辑后再次确认提交 |
| `/commit fix: 修复空输入` | 不调用 AI，直接预览和确认 |
| `/git-auto` | 切换本次运行的自动提醒，重载或新会话恢复默认开启 |
| `/push` | 确认后推送当前分支至 origin 同名分支并设置 upstream，不强推 |
| `/pr main` | 指定目标分支，编辑标题和描述，确认后用 `gh pr create` 创建 PR；省略分支时询问 |

### 语言

扩展加载时先读取 `PI_GIT_LOCALE`。未设置或不支持时，使用 `LC_ALL`、`LC_MESSAGES`、`LANG` 中第一个非空值；没有匹配时回退到英文。支持 `en`、`zh-CN`（也接受 `zh`、`zh_CN.UTF-8` 等区域格式；所有中文区域使用简体中文）。

```sh
PI_GIT_LOCALE=zh-CN pi -e ./index.ts
PI_GIT_LOCALE=en pi -e ./index.ts
```

以上命令从扩展目录运行。已安装扩展时可省略 `-e ./index.ts`，从目标项目启动 Pi。切换语言后请重启 Pi。选项只影响扩展的界面和 AI 排查，不会翻译命令、文件名、分支、手写提交信息或 Pi / Git 自带界面。AI 生成的提交信息优先使用最近用户请求的语言，无法判断时使用扩展语言。

### Git 操作窗口

在 Pi 交互终端中，`/init`、`/commit`、`/push`、`/pr` 和自动提交提醒会打开类似 [pi-btw](https://github.com/dbachelder/pi-btw) 的浮动窗口。确认、输入、AI 排查和操作结果都显示在窗口内，不开启新的系统终端或 Pi 会话。`/git-auto` 仍是即时开关。

用方向键选择，`Enter` 确定，`Esc` 取消当前提示或关闭结果。内容较多时用 `Page Up` / `Page Down` 翻页；多行编辑可用 `Shift+Enter` 或 `Ctrl+J` 换行。HTTPS 凭据输入会暂时退到真实终端，完成后返回窗口。RPC 继续使用原有交互，不打开浮窗。

### 初始化项目

在项目根目录使用 `/init`，或直接指定不含凭据的仓库地址：

```text
/init https://github.com/org/repo.git
/init git@github.com:org/repo.git
/init ssh://git@git.example.com:2222/org/repo.git
```

远端仓库需已创建。确认后，新仓库使用 `main`，已有仓库保留当前分支。扩展通过 `git ls-remote` 验证读取，再用 `git push --dry-run --no-verify` 预检推送。没有本地提交时使用临时仓库作为推送源，随后清理。不会实际推送、拉取、合并或在项目中自动创建提交。预检不能保证目标分支允许写入，服务端策略仍可能拒绝实际推送。

- HTTPS：优先使用已有凭据。失败后可在交互终端中确认重试，由 Git 或系统凭据管理器请求用户名和密码 / Token。GitHub HTTPS 使用个人访问令牌而非账户密码。不要将凭据粘贴到 Pi、命令参数或 URL 中。是否保存凭据由 Git credential helper 决定。RPC 请先在系统中完成认证。
- SSH：使用已有 SSH 配置和 ssh-agent。验证失败时可指定私钥路径（如 `~/.ssh/id_ed25519`），确认后用该路径重试。成功后仅保存到本仓库的 `core.sshCommand`，会影响该仓库所有 SSH 远端。请先在终端核验主机指纹，有口令的私钥请先用 `ssh-add` 加载。
- 预检失败或中途取消不会替换原 `origin`；已完成的本地 `git init` 会保留。多地址、独立 pushurl、地址重写或父仓库中的子目录请在终端处理。

### 提交与发布

交互终端中，扩展在 `before_agent_start` 和 `agent_settled` 比较 Git 状态、暂存差异和文件元数据，Agent 中止、工作区干净或没有检测到变化时不提醒。检测不区分 Agent 和外部编辑器，不扫描超过 500 个变更文件的仓库；漏检可手动 `/commit`。RPC 只支持手动交互，print/json 模式不执行 Git 操作。

**提交范围**：已有暂存内容时只提交暂存区，包括之前手动暂存的文件。否则先展示清单，确认后才执行仓库范围的 `git add -A`，包括未跟踪且未忽略的文件。取消后续步骤不会撤销暂存。如需部分提交，先在终端 `git add -p`。确认时检查分支和文件，避免并发修改。仅支持具名分支。

**AI 隔离**：选择生成后通过 `ctx.modelRegistry.complete` 调用当前模型，每次使用全新 sessionId、独立消息列表，不切换 Pi 主会话，不保存子会话，不提供工具。输入仅包含生成指令、当前分支最近一条用户文本（前 1200 字符）、最后一条助手文本（末 6 行，最多 1000 字符）及暂存变更类型和路径（前 1600 字符）。不读取思考块、工具结果或 Git diff 正文作为模型输入。会尝试过滤常见凭据格式，但不能保证识别所有敏感数据；如有敏感信息，请使用手写模式。独立请求仍按模型服务计费。模型失败时可手填。

**发布范围**：`/pr` 仅支持 GitHub.com 的普通 SSH/HTTPS origin，读写地址需一致。先推送到同名分支，不自动推送或合并。标题默认取最后一次提交的标题，不调用 AI。推送或 PR 超时后请检查远端实际状态再重试。

### 排查错误

Git 命令意外失败时，扩展先给出本地提示，再自动用当前模型进行一次独立排查（每次请求最多等待 20 秒）。预期的探测结果（例如缺少可选配置）和用户主动取消不触发诊断。没有模型或模型调用失败时，仍可按本地提示处理。模型没有工具，不会执行命令或自动重试。

诊断只发送命令名称、退出状态和扩展生成的提示，不发送 Git 原始输出、参数、提交内容或对话历史。若需要更多信息，Pi 会询问一次；只有你提交的补充描述才会发送给模型，不要粘贴凭据、仓库地址或原始日志。独立请求仍按模型服务计费。

如遇提交身份缺失，Pi 可提示输入姓名和邮箱并确认写入当前仓库，输入值不传给诊断模型。保存后手动重试 `/commit`，之前的暂存内容会保留。超时或中断后，请先检查实际状态再重试。

## 开发

使用 Node.js 22.13+，执行 `npm ci`、`npm run check`、`npm test`。测试使用临时仓库和本地裸远端，模拟模型与 GitHub API 交互，不向外部仓库发布。

### 发布到 npm

[Pi 扩展目录](https://pi.dev/packages) 收录带有 `pi-package` 关键字的公开 npm 包。直接从 GitHub 安装不会让扩展进入目录。

完成上述开发检查后，使用有发布权限的 npm 账号运行：

```sh
npm pack --dry-run
npm publish --access public
npm view pi-git-extension name version keywords --registry=https://registry.npmjs.org/
```

确认 npm 已显示该版本后，在 Pi 扩展目录搜索 `pi-git-extension`。新版本可能需要等一段时间才会被收录。

## 许可证

[MIT](LICENSE)
