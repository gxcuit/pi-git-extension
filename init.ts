import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

const exec = promisify(execFile);
export class GitError extends Error {}

function transport(url: string) {
  // No URL credentials, query strings, local transports or remote helper syntax.
  const pattern = /^(https:\/\/|ssh:\/\/(?:[\w.-]+@)?|[\w.-]+@)([a-z0-9][\w.-]*)(:\d+)?([/:])([\w.~/-]+)$/i;
  const m = pattern.exec(url);
  if (!m || (m[1].includes('://') ? m[4] !== '/' : m[4] !== ':' || m[3]) ||
      m[5].startsWith('-') || m[5].split('/').includes('..')) {
    throw new GitError('请输入不含凭据的 HTTPS 或 SSH 仓库地址，如 git@github.com:org/repo.git。');
  }
  return m[1] === 'https://' ? 'https' : 'ssh';
}

async function keyCommand(value: string) {
  const path = value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
  if (!isAbsolute(path) || /[\p{Cc}%]/u.test(path) || path.endsWith('.pub') ||
      !(await stat(path).catch(() => undefined))?.isFile()) {
    throw new GitError('请指定现有 SSH 私钥的绝对路径或 ~/.ssh/…，不要输入密钥内容。');
  }
  // Git passes core.sshCommand through a shell. Quote even paths containing apostrophes.
  return `ssh -o IdentitiesOnly=yes -i '${path.replaceAll("'", "'\\''")}'`;
}

async function terminalAuth(ctx: ExtensionContext, retry: () => Promise<boolean>) {
  if (ctx.mode !== 'tui' || !process.stdin.isTTY) {
    throw new GitError('请先通过系统 Git 凭据管理器登录，然后重新执行 /init。');
  }
  return ctx.ui.custom<boolean>(async (tui, _theme, _kb, done) => {
    tui.stop();
    let ok = false;
    try {
      process.stdout.write('\n请在 Git 提示中输入用户名和密码或访问令牌（不会显示密码）。\n');
      ok = await retry();
    } finally {
      tui.start();
      tui.requestRender(true);
      done(ok);
    }
    return { render: () => [], invalidate() {} };
  });
}

export async function initialize(ctx: ExtensionContext, signal: AbortSignal, arg: string) {
  const { cwd, ui } = ctx;
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'].some(k => process.env[k])) {
    throw new GitError('检测到自定义 Git 工作区环境变量，请在普通项目目录中运行 /init。');
  }
  const ask = (title: string, body: string) => ui.confirm(title, body, { signal, timeout: 120000 });
  const git = async (args: string[], dir = cwd, env: NodeJS.ProcessEnv = {}) => {
    signal.throwIfAborted();
    const result = await exec('git', args, { cwd: dir, signal, timeout: 60000, maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GCM_INTERACTIVE: 'never', ...env } });
    return result.stdout.trimEnd();
  };
  const optional = async (args: string[]) => git(args).catch(e => {
    if (e.code === 1) return '';
    throw e;
  });
  const root = await git(['rev-parse', '--show-toplevel']).catch(async e => {
    if (e.code !== 128 || await stat(join(cwd, '.git')).catch(() => undefined) ||
        await git(['rev-parse', '--git-dir']).then(() => true, () => false)) {
      throw new GitError('无法确认工作区，请先检查 Git 仓库状态。');
    }
    return '';
  });
  if (root && await realpath(root) !== await realpath(cwd)) throw new GitError('当前目录位于现有仓库内，请在项目根目录运行 /init。');
  const origin = async () => {
    const urls = await optional(['config', '--get-all', 'remote.origin.url']);
    if (urls.includes('\n') || await optional(['config', '--get-all', 'remote.origin.pushurl'])) {
      throw new GitError('origin 有多个地址或独立 pushurl，请在终端检查配置。');
    }
    return urls;
  };
  const old = root ? await origin() : '';
  let url = arg;
  if (!url && old) {
    const choice = await ui.select('已有 origin', ['取消', '检查当前地址', '更换地址'], { signal });
    if (choice === '检查当前地址') url = old;
    else if (choice !== '更换地址') return;
  }
  if (!url) url = (await ui.input('origin 地址（不要输入账号密码或 Token）', 'https://github.com/org/repo.git', { signal }))?.trim() ?? '';
  if (!url) return;
  const protocol = transport(url);
  const init = root ? '使用已有仓库' : '初始化 Git 仓库（main）';
  if (!await ask(init, `${cwd}\n${old && old !== url ? '替换已有 origin' : 'origin'}: ${url}\n检查读取和推送权限，不会实际推送。`)) return;
  if (!root) {
    await git(['init', '-b', 'main']);
    ui.notify('已初始化本地仓库。远端验证成功后才会配置 origin。', 'info');
  }
  if (await origin() !== old) throw new GitError('origin 已变化，请重新执行 /init。');
  const originalSSH = await optional(['config', '--get', 'core.sshCommand']);
  let ssh = '';
  // An unborn HEAD cannot be used as a push source. Build a disposable local
  // commit for the dry run, never adding files or commits to the user's project.
  const head = await optional(['rev-parse', '--verify', '--quiet', 'HEAD']);
  const scratch = head ? undefined : await mkdtemp(join(tmpdir(), 'pi-git-check-'));
  let readable = false;
  try {
    if (scratch) {
      await git(['init', '--template=', '-b', 'main'], scratch);
      await git(['-c', 'user.name=Pi', '-c', 'user.email=pi@example.invalid', '-c', 'core.hooksPath=/dev/null',
        'commit', '--allow-empty', '--no-gpg-sign', '-m', 'Temporary permission check'], scratch);
    }
    const source = scratch ?? cwd;
    // Never silently authenticate against a URL rewritten to a different destination.
    const probe = `pi-check-${randomUUID()}`;
    for (const dir of new Set([cwd, source])) {
      const listing = await git(['-c', `remote.${probe}.url=${url}`, 'remote', '-v'], dir, { LC_ALL: 'C' });
      const effective = listing.split('\n').filter(line => line.startsWith(`${probe}\t`));
      if (effective.length !== 2 || effective.some(line => !line.startsWith(`${probe}\t${url} (`))) {
        throw new GitError('Git 配置会重写远端地址，请使用实际目标地址。');
      }
    }
    const target = `HEAD:refs/heads/pi-access-check-${randomUUID()}`;
    const verify = async (interactive = false) => {
      const env: NodeJS.ProcessEnv = protocol === 'ssh'
        ? { GIT_SSH_COMMAND: `${ssh || process.env.GIT_SSH_COMMAND || originalSSH || 'ssh'} -o BatchMode=yes -o StrictHostKeyChecking=yes` }
        : interactive ? { GIT_TERMINAL_PROMPT: '1', GCM_INTERACTIVE: 'always' } : {};
      try {
        if (!readable || ssh) {
          await git(['ls-remote', '--', url, 'HEAD'], cwd, env);
          readable = true;
        }
        await git(['push', '--dry-run', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', '--', url, target], source, env);
        return true;
      } catch (e) {
        signal.throwIfAborted();
        if ((e as { killed?: boolean }).killed) throw new GitError('权限检查超时。');
        return false;
      }
    };
    if (!await verify()) {
      const reason = readable ? '可读取，但推送检查未通过。' : '读取失败，请检查网络、仓库地址、权限及 SSH 主机指纹。';
      if (protocol === 'https') {
        if (!await ask('使用 Git 登录并重试？', `${reason}\nGit 将请求用户名和密码或 Token，凭据由系统 Git 管理。`)) return;
        if (!await terminalAuth(ctx, () => verify(true))) throw new GitError('认证或推送检查未通过，未修改 origin。');
      } else {
        if (process.env.GIT_SSH_COMMAND) throw new GitError(`${reason} 请先检查环境变量 GIT_SSH_COMMAND，它优先于本地 SSH 配置。`);
        const path = await ui.input(`${reason}\n指定 SSH 私钥路径（不要粘贴私钥）`, '~/.ssh/id_ed25519', { signal });
        if (!path?.trim()) return;
        ssh = await keyCommand(path.trim());
        if (!await ask('使用并保存此 SSH 设置？', `${ssh}\n验证成功后写入本仓库 core.sshCommand，影响所有 SSH 远端。`)) return;
        if (!await verify()) throw new GitError('SSH 检查未通过，请检查权限、已知主机和 ssh-agent，未修改 origin。');
      }
    }
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
  if (await origin() !== old || await optional(['config', '--get', 'core.sshCommand']) !== originalSSH) {
    throw new GitError('Git 配置已变化，请重新执行 /init。');
  }
  if (url !== old) await git(['remote', old ? 'set-url' : 'add', 'origin', url]);
  if (ssh) await git(['config', '--local', 'core.sshCommand', ssh]);
  ui.notify('origin 已配置。读取和推送预检通过；分支保护等限制以实际推送为准。', 'info');
}
