export class GitError extends Error {}

export class GitCommandError extends GitError {
  readonly code: number | string;
  readonly notRepository: boolean;
  readonly identityRequired: boolean;
  constructor(message: string, code: number | string, notRepository = false, identityRequired = false) {
    super(message);
    this.code = code;
    this.notRepository = notRepository;
    this.identityRequired = identityRequired;
  }
}

export function gitOperation(args: string[]) {
  let i = 0;
  // Skip the global options used by this extension, not command arguments.
  while (args[i] === '-c' || args[i] === '--no-optional-locks') i += args[i] === '-c' ? 2 : 1;
  return args[i];
}

// Match known diagnostics, but never echo stdout/stderr: hooks and remotes can
// print arbitrary text, including credentials. Unknown or localized messages
// fall back to a command-specific hint and the exit code.
const missingIdentity = /Author identity unknown|Committer identity unknown|empty ident name|unable to auto-detect email address|no email was given and auto-detection is disabled/i;

function gitHint(cmd: string, operation: string, output: string): string | undefined {
  if (/^spawn \S+ ENOENT\s*$/m.test(output)) return `请检查 ${cmd} 是否已安装、是否在 PATH 中，以及工作目录是否存在。`;
  if (/^spawn \S+ (?:EACCES|EPERM)\s*$/m.test(output)) return `无法启动 ${cmd}，请检查可执行文件及工作目录的权限。`;
  if (cmd === 'gh' && /gh auth login|not logged in|GH_TOKEN|HTTP 401/i.test(output)) {
    return '请在终端运行 gh auth status 检查登录状态，必要时运行 gh auth login。';
  }
  if (/detected dubious ownership|unsafe repository/i.test(output)) return 'Git 不信任此目录的所有权；请核对目录所有者和来源，不要全局关闭所有权检查。';
  if (/not a git repository|must be run in a work tree|not a git directory/i.test(output)) return '当前目录不在有效的 Git 工作区内，请切换到项目仓库。';
  if (/bad config line|bad boolean config value|invalid config file/i.test(output)) return 'Git 配置无效，请在终端检查仓库及用户级 Git 配置。';
  if (/\.lock[’'"‘]?\s*:\s*File exists|another git process seems to be running/i.test(output)) return 'Git 锁已存在；请等待其他 Git 操作完成，再检查是否有残留锁文件。';
  if (missingIdentity.test(output)) {
    return 'Git 提交身份缺失或无效。请设置 git config --local user.name "你的名字" 和 git config --local user.email "你的邮箱"，并用 git var GIT_AUTHOR_IDENT 和 git var GIT_COMMITTER_IDENT 检查后重试。';
  }
  if (/unmerged files|unmerged paths|fix conflicts and then commit/i.test(output)) return '还有未解决的冲突。请用 git status 检查，解决冲突并暂存后再继续。';
  if (/gpg failed to sign|failed to sign the data|signing failed|no secret key|user\.signingkey needs to be set/i.test(output)) return '提交签名失败，请检查 Git 签名配置、签名密钥及签名代理是否可用。';
  if (/ref HEAD is not a symbolic ref|HEAD does not point to a branch/i.test(output)) return '当前处于 detached HEAD，请先切换到具名分支。';
  if (operation === 'rev-parse' && /needed a single revision|ambiguous argument ['‘]HEAD['’]/i.test(output)) return '无法解析 HEAD；如果仓库尚无提交，请先创建首次提交。';
  if (/No such remote ['‘]?origin\b/i.test(output)) return '未配置 origin；请用 git remote 检查，或运行 /init 配置远端。';
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(output)) return 'SSH 主机校验失败，请通过可信渠道核对服务器指纹，再检查 known_hosts。';
  if (/Permission denied \(publickey|Authentication failed|could not read (?:Username|Password)|invalid username or token/i.test(output)) return '远端认证失败，请在终端检查系统 Git 凭据，或检查 SSH 密钥与 ssh-agent。';
  if (/Could not resolve host(?:name)?|Failed to connect|Connection (?:timed out|refused)|SSL certificate problem|TLS handshake/i.test(output)) return '无法连接远端，请检查网络、远端地址、代理及证书配置。';
  if (/\[rejected\].*(?:non-fast-forward|fetch first)|non-fast-forward updates were rejected/i.test(output)) return '远端分支包含本地没有的提交；请先 fetch 并检查、整合差异后再推送。';
  if (/protected branch|repository rule violations|\[remote rejected\]|permission .* denied to|write access to repository not granted|repository not found/i.test(output)) return '远端拒绝访问或更新，请检查仓库地址、账号权限、分支保护及服务端规则。';
  if (/Permission denied|Operation not permitted|Read-only file system/i.test(output)) return '权限不足或文件系统只读，请检查仓库目录及文件权限。';
  if (/No space left on device|Disk quota exceeded/i.test(output)) return '磁盘空间或配额不足，请释放空间后检查仓库状态。';
  if (operation === 'commit' && /nothing (?:added )?to commit|no changes added to commit/i.test(output)) return '没有可提交的暂存改动，请用 git status 检查。';
  if (operation === 'commit' && /empty commit message/i.test(output)) return '提交信息为空，请填写有效的提交信息。';
  return undefined;
}

export function commandFailure(cmd: string, operation: string, code: number | string, output = '') {
  const hint = gitHint(cmd, operation, output) ?? (operation === 'commit'
    ? '请在终端检查 git status、提交钩子（hook）和 Git 配置。'
    : '请在终端检查对应操作的原始错误。');
  const notRepository = cmd === 'git' && code === 128 && /^fatal: not a git repository\b/im.test(output);
  return new GitCommandError(`${cmd} ${operation} 失败 (${code})：${hint}`, code, notRepository,
    cmd === 'git' && operation === 'commit' && missingIdentity.test(output));
}
