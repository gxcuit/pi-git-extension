import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

import { GitError, GitCommandError, commandFailure, gitOperation } from './git-errors.ts';
import type { GitUI } from './git-window.ts';
import type { Messages } from './i18n.ts';

const exec = promisify(execFile);

function transport(url: string, messages: Messages) {
  // No URL credentials, query strings, local transports or remote helper syntax.
  const pattern = /^(https:\/\/|ssh:\/\/(?:[\w.-]+@)?|[\w.-]+@)([a-z0-9][\w.-]*)(:\d+)?([/:])([\w.~/-]+)$/i;
  const m = pattern.exec(url);
  if (!m || (m[1].includes('://') ? m[4] !== '/' : m[4] !== ':' || m[3]) ||
      m[5].startsWith('-') || m[5].split('/').includes('..')) {
    throw new GitError(messages.invalidRemoteUrl);
  }
  return m[1] === 'https://' ? 'https' : 'ssh';
}

async function keyCommand(value: string, messages: Messages) {
  const path = value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
  if (!isAbsolute(path) || /[\p{Cc}%]/u.test(path) || path.endsWith('.pub') ||
      !(await stat(path).catch(() => undefined))?.isFile()) {
    throw new GitError(messages.invalidKeyPath);
  }
  // Git passes core.sshCommand through a shell. Quote even paths containing apostrophes.
  return `ssh -o IdentitiesOnly=yes -i '${path.replaceAll("'", "'\\''")}'`;
}

async function terminalAuth(ctx: ExtensionContext, ui: GitUI, messages: Messages, retry: () => Promise<boolean>) {
  if (ctx.mode !== 'tui' || !process.stdin.isTTY) {
    throw new GitError(messages.systemCredentialLogin);
  }
  return ui.custom<boolean>(async (tui, _theme, _kb, done) => {
    tui.stop();
    let ok = false;
    try {
      process.stdout.write(`\n${messages.terminalCredentialPrompt}\n`);
      ok = await retry();
    } finally {
      tui.start();
      tui.requestRender(true);
      done(ok);
    }
    return { render: () => [], invalidate() {} };
  });
}

export async function initialize(ctx: ExtensionContext, ui: GitUI, signal: AbortSignal, arg: string, messages: Messages,
  diagnoseCheck: (error: GitCommandError) => Promise<void>, missingOriginOnly = false) {
  const { cwd } = ctx;
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'].some(k => process.env[k])) {
    throw new GitError(messages.customGitEnv);
  }
  const ask = (title: string, body: string) => ui.confirm(title, body, { signal, timeout: 120000 });
  const git = async (args: string[], dir = cwd, env: NodeJS.ProcessEnv = {}, allowMissing = false) => {
    signal.throwIfAborted();
    const operation = gitOperation(args);
    try {
      const result = await exec('git', args, { cwd: dir, signal, timeout: 60000, maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GCM_INTERACTIVE: 'never', ...env } });
      signal.throwIfAborted();
      return result.stdout.trimEnd();
    } catch (e) {
      signal.throwIfAborted();
      const failure = e as { code?: string | number; killed?: boolean; stderr?: string; stdout?: string };
      if (allowMissing && failure.code === 1 && !failure.stderr?.trim()) return '';
      if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new GitCommandError(messages.initOutputLimit(operation), 'output-limit');
      if (failure.killed) throw new GitCommandError(messages.commandInterrupted('git', operation), 'interrupted');
      // Do not include execFile's error message: it can contain the full command line.
      const output = typeof failure.code === 'string' ? `spawn git ${failure.code}` : `${failure.stderr ?? ''}\n${failure.stdout ?? ''}`;
      throw commandFailure(messages, 'git', operation, failure.code ?? messages.unknownExitCode, output);
    }
  };
  const optional = (args: string[]) => git(args, cwd, {}, true);
  const root = await git(['rev-parse', '--show-toplevel'], cwd, { LC_ALL: 'C' }).catch(async e => {
    if (!(e instanceof GitCommandError) || !e.notRepository || await stat(join(cwd, '.git')).catch(() => undefined) ||
        await git(['rev-parse', '--git-dir']).then(() => true, () => false)) throw e;
    signal.throwIfAborted();
    return '';
  });
  if (root && await realpath(root) !== await realpath(cwd)) throw new GitError(messages.runInitFromRoot);
  const origin = async () => {
    const urls = await optional(['config', '--get-all', 'remote.origin.url']);
    if (urls.includes('\n') || await optional(['config', '--get-all', 'remote.origin.pushurl'])) {
      throw new GitError(messages.complexOrigin);
    }
    return urls;
  };
  const old = root ? await origin() : '';
  if (missingOriginOnly && (!root || old)) throw new GitError(messages.repoChanged);
  let url = arg;
  if (!url && old) {
    const choice = await ui.select(messages.existingOrigin, [messages.cancel, messages.checkOrigin, messages.replaceOrigin], { signal });
    if (choice === messages.checkOrigin) url = old;
    else if (choice !== messages.replaceOrigin) return;
  }
  if (!url) url = (await ui.input(messages.originInput, 'https://github.com/org/repo.git', { signal }))?.trim() ?? '';
  if (!url) return;
  const protocol = transport(url, messages);
  const init = root ? messages.useExistingRepo : messages.initializeRepo;
  if (!await ask(init, `${cwd}\n${old && old !== url ? messages.replaceOriginLabel : 'origin'}: ${url}\n${messages.remotePreflight}`)) return;
  if (!root) {
    await git(['init', '-b', 'main']);
    ui.notify(messages.localRepoInitialized, 'info');
  }
  if (await origin() !== old) throw new GitError(messages.originChanged);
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
        throw new GitError(messages.remoteRewrite);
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
        return undefined;
      } catch (e) {
        signal.throwIfAborted();
        if (!(e instanceof GitCommandError)) throw e;
        return e;
      }
    };
    const failure = await verify();
    if (failure) {
      if (typeof failure.code !== 'number') throw failure;
      await diagnoseCheck(failure);
      const reason = `${readable ? messages.pushCheckFailed : messages.readCheckFailed}\n${failure.message}`;
      if (protocol === 'https') {
        if (!await ask(messages.retryGitLogin, `${reason}\n${messages.systemCredentials}`)) return;
        let retryFailure: GitCommandError | undefined;
        await terminalAuth(ctx, ui, messages, async () => {
          retryFailure = await verify(true);
          return !retryFailure;
        });
        signal.throwIfAborted();
        if (retryFailure) throw retryFailure;
      } else {
        if (process.env.GIT_SSH_COMMAND) throw new GitError(`${reason} ${messages.sshEnvOverride}`);
        const path = await ui.input(`${reason}\n${messages.sshKeyInput}`, '~/.ssh/id_ed25519', { signal });
        if (!path?.trim()) return;
        ssh = await keyCommand(path.trim(), messages);
        if (!await ask(messages.saveSsh, `${ssh}\n${messages.saveSshDetails}`)) return;
        const retryFailure = await verify();
        if (retryFailure) throw retryFailure;
      }
    }
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
  if (await origin() !== old || await optional(['config', '--get', 'core.sshCommand']) !== originalSSH) {
    throw new GitError(messages.gitConfigChanged);
  }
  if (url !== old) await git(['remote', old ? 'set-url' : 'add', 'origin', url]);
  if (ssh) await git(['config', '--local', 'core.sshCommand', ssh]);
  ui.notify(messages.originConfigured, 'info');
  return url;
}
