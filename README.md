# pi-git-assistant

面向 Pi 1.10.0 的 Git 扩展。使用斜杠命令和 UI，不注册模型工具，不向主对话追加消息。

## 使用

切换到一个已有的 Git 仓库，临时启动：

```sh
pi -e /home/gao/pi-git-extension/index.ts
```

长期使用可执行 `pi install /home/gao/pi-git-extension`，然后重启 Pi。安装到其他位置时替换路径。需要 Git；创建 PR 还需要安装 GitHub CLI 并完成 `gh auth login`。

| 命令 | 行为 |
| --- | --- |
| `/init [URL]` | 初始化本地 Git 仓库，验证并配置 origin；省略 URL 时交互输入或检查现有远端 |
| `/commit` | 选择 AI 生成或手写，编辑后再次确认提交 |
| `/commit fix: 修复空输入` | 不调用 AI，直接预览和确认 |
| `/git-auto` | 切换本次运行的自动提醒，重载或新会话恢复默认开启 |
| `/push` | 确认后推送当前分支至 origin 同名分支并设置 upstream，不强推 |
| `/pr main` | 指定目标分支，编辑标题和描述，确认后用 `gh pr create` 创建 PR；省略分支时询问 |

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

## 开发

使用 Node.js 22.13+，执行 `npm ci`、`npm run check`、`npm test`。测试使用临时仓库和本地裸远端，模拟模型与 GitHub API 交互，不向外部仓库发布。
