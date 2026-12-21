import { createHash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

import { GitError, GitCommandError, commandFailure, gitOperation, type Recovery } from './git-errors.ts';
import { initialize } from './init.ts';
import { withGitWindow, type GitUI } from './git-window.ts';
import { getMessages, resolveLocale, type Messages } from './i18n.ts';

const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, c => c === '\n' ? c : ' ').trim();

function redact(text: string) {
  return text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi, '[redacted]')
    .replace(/https?:\/\/[^\s/]+@/gi, '[redacted]@')
    .replace(/^.*(?:api[_-]?key|secret|token|password|authorization|密码|密钥|gh[pousr]_|github_pat_|sk-[\w-]{12}).*$/gim, '[redacted]');
}

function conversation(ctx: ExtensionContext) {
  let reply = '';
  for (const entry of ctx.sessionManager.getBranch().slice().reverse()) {
    if (entry.type !== 'message') continue;
    const m = entry.message;
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = typeof m.content === 'string' ? m.content : m.content
      .filter(p => p.type === 'text').map(p => p.text).join('\n');
    if (m.role === 'user') return { request: redact(text).slice(0, 1200), reply };
    if (!reply) reply = redact(text).trim().split(/\r?\n/).slice(-6).join('\n').slice(-1000);
  }
  return { request: '', reply };
}

async function draft(ctx: ExtensionContext, files: string, signal: AbortSignal, messages: Messages) {
  if (!ctx.model) return '';
  const input = JSON.stringify({ ...conversation(ctx), staged: redact(files).slice(0, 1600) });
  // Use a fresh provider session, with no tools, parent history or session writes.
  const result = await ctx.modelRegistry.complete(ctx.model, {
    messages: [{ role: 'user', timestamp: Date.now(), content: [{ type: 'text', text:
      `${messages.draftPrompt}\n${input}` }] }],
  }, { sessionId: randomUUID(), cacheRetention: 'none', signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]) });
  if (result.stopReason !== 'stop') return '';
  const text = result.content.find(p => p.type === 'text')?.text ?? '';
  return clean(text).split('\n')[0].slice(0, 160);
}

async function diagnose(ctx: ExtensionContext, ui: GitUI, signal: AbortSignal, error: GitCommandError, messages: Messages,
  { allowContext = true, allowedAction }: { allowContext?: boolean; allowedAction?: Recovery } = {}) {
  signal.throwIfAborted();
  ui.notify(error.message, 'error');
  if (!ctx.model) return; // The local diagnostic and any built-in recovery still work offline.
  const model = ctx.model;
  ui.notify(messages.diagnosing, 'info');
  const ask = async (context?: string) => {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
    try {
      const result = await ctx.modelRegistry.complete(model, {
        systemPrompt: messages.diagnosticPrompt,
        messages: [{ role: 'user', timestamp: Date.now(), content: [{ type: 'text',
          text: JSON.stringify({ diagnostic: error.message, allowedAction, context }) }] }],
      }, { sessionId: randomUUID(), cacheRetention: 'none', maxTokens: 500,
        signal: requestSignal });
      if (requestSignal.aborted || result.stopReason !== 'stop') return;
      const text = result.content.filter(p => p.type === 'text').map(p => p.text).join('').trim();
      const answer = JSON.parse(text.replace(/^```(?:json)?\s*\n([\s\S]*)\n```$/i, '$1'));
      if (typeof answer?.cause !== 'string' || typeof answer.nextStep !== 'string' || typeof answer.needsContext !== 'boolean') return;
      const cause = clean(redact(answer.cause)).slice(0, 400);
      const nextStep = clean(redact(answer.nextStep)).slice(0, 550);
      const action = !answer.needsContext && answer.action === allowedAction ? allowedAction : undefined;
      if (cause && nextStep) return { cause, nextStep, needsContext: answer.needsContext, action };
    } catch { /* no provider errors or raw content in the UI */ }
  };
  const show = (answer: Awaited<ReturnType<typeof ask>>) => {
    signal.throwIfAborted();
    if (answer) ui.notify(messages.diagnosticAdvice(answer.cause, answer.nextStep), 'info');
    else ui.notify(messages.diagnosticUnavailable, 'warning');
  };
  const answer = await ask();
  show(answer);
  if (allowedAction || !allowContext || !answer?.needsContext) return answer?.action;
  const input = await ui.input(messages.diagnosticContext,
    messages.diagnosticExample, { signal, timeout: 120000 });
  signal.throwIfAborted();
  const context = clean(redact(input ?? '')).slice(0, 600);
  if (context) show(await ask(context)); // One follow-up; never an open-ended loop.
}

function repo(pi: ExtensionAPI, ctx: ExtensionContext, ui: GitUI, signal: AbortSignal, messages: Messages) {
  async function run(cmd: string, ...args: string[]) {
    signal.throwIfAborted();
    const r = await pi.exec(cmd, args, { cwd: ctx.cwd, signal, timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    signal.throwIfAborted();
    const operation = cmd === 'git' ? gitOperation(args) : args.slice(0, 2).join(' ');
    if (r.truncated) throw new GitCommandError(messages.repoOutputLimit(cmd, operation), r.code);
    if (r.killed) throw new GitCommandError(messages.commandInterrupted(cmd, operation), r.code);
    if (r.code !== 0) throw commandFailure(messages, cmd, operation, r.code, r.stderr, r.stdout);
    return r.stdout.replace(/\n$/, '');
  }
  const git = (...args: string[]) => run('git', ...args);
  const status = () => git('--no-optional-locks', 'status', '--porcelain=v1', '-uall', '--ignore-submodules=dirty');
  const branch = () => git('symbolic-ref', '--short', 'HEAD');
  const confirm = (title: string, body: string) => ui.confirm(title, body, { signal, timeout: 120000 });
  const changed = () => { throw new GitError(messages.repoChanged); };

  // One recovery budget per manual command, including setup and the retry.
  let recovering = false;
  async function report(error: unknown) {
    if (signal.aborted) return;
    if (!recovering && error instanceof GitCommandError) await diagnose(ctx, ui, signal, error, messages);
    else ui.notify(error instanceof GitError ? error.message : messages.operationFailed, 'error');
  }

  async function runApproved(check: () => Promise<void>, execute: () => Promise<string>) {
    await check();
    try {
      await execute();
    } catch (error) {
      if (recovering || !(error instanceof GitCommandError) || !error.recovery) throw error;
      recovering = true;
      const action = await diagnose(ctx, ui, signal, error, messages, { allowedAction: error.recovery });
      if (error.recovery === 'configureIdentity') {
        // Keep repository-local setup available even offline, without replaying the commit.
        const retry = action === 'configureIdentity';
        const saved = await configureIdentity(retry);
        if (!saved || !retry) return false;
      } else if (action === 'retry') {
        await delay(1000, undefined, { signal });
      } else return false;
      await check();
      ui.notify(messages.retrying, 'info');
      await execute();
    }
    return true;
  }

  const indexDiff = (...args: string[]) => git('diff', '--cached', '--no-renames', '--no-relative', '--ignore-submodules=none', ...args);
  const staged = () => indexDiff('--raw', '--no-abbrev', '-z');
  const revision = () => git('rev-parse', '--revs-only', 'HEAD'); // empty on an unborn branch
  const ref = async () => JSON.stringify([await git('symbolic-ref', 'HEAD'), await revision()]);

  async function snapshot() {
    const root = await git('rev-parse', '--show-toplevel');
    const head = await ref();
    const state = await git('--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall', '--no-renames', '--ignore-submodules=dirty');
    const rows = state.split('\0').filter(Boolean);
    if (rows.length > 500) throw new GitError(messages.snapshotTooManyFiles);
    const index = await staged();
    const hash = createHash('sha256').update(state).update(index);
    const paths = new Map<string, string>();
    for (const row of rows) {
      signal.throwIfAborted();
      const path = row.slice(3);
      // Detect edits to dirty files without reading their contents.
      const stat = await lstat(join(root, path), { bigint: true }).catch(() => undefined);
      const stamp = `${row.slice(0, 2)}:${stat?.mtimeNs}:${stat?.ctimeNs}:${stat?.size}`;
      paths.set(path, stamp);
      hash.update(`${stamp};`);
    }
    return { root, head, index, paths, stamp: hash.digest('hex') };
  }

  async function requireNormalWorktree() {
    const markers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];
    const files = (await git('rev-parse', '--path-format=absolute', ...markers.flatMap(marker => ['--git-path', marker]))).split('\n');
    if (files.length !== markers.length) throw new GitError(messages.autoStageManually);
    for (const file of files) {
      const exists = await lstat(file).then(() => true, (e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return false;
        throw e;
      });
      if (exists) throw new GitError(messages.autoInProgress);
    }
  }

  async function autoCommit(start: Awaited<ReturnType<typeof snapshot>>) {
    const end = await snapshot();
    if (!end.paths.size || start.stamp === end.stamp) return;
    if (start.root !== end.root || start.head !== end.head) changed();
    const paths = [...end.paths.keys()].filter(path => !start.paths.has(path));
    if (start.index || [...end.paths].some(([path, stamp]) => start.paths.has(path) && start.paths.get(path) !== stamp)) {
      throw new GitError(messages.autoExistingChanges);
    }
    if (!paths.length) return;
    if (paths.length > 40 || paths.join('\n').length > 3000 || paths.some(path => path.includes('\uFFFD'))) {
      throw new GitError(messages.autoStageManually);
    }
    if ([...end.paths.values()].some(stamp => /^(?:.U|U.|AA|DD):/.test(stamp))) throw new GitError(messages.conflicts);
    await requireNormalWorktree();
    await git('var', 'GIT_AUTHOR_IDENT');
    await git('var', 'GIT_COMMITTER_IDENT');
    const files = paths.map(path => `${end.paths.get(path)!.slice(0, 2)}\t${path}`).join('\n');
    const subject = await draft(ctx, files, signal, messages).catch(() => '');
    signal.throwIfAborted();
    const safeSubject = clean(redact(subject));
    const message = safeSubject && safeSubject === subject ? safeSubject : messages.autoFallbackSubject;
    const current = await snapshot();
    if (end.root !== current.root || end.head !== current.head || end.stamp !== current.stamp) changed();
    await requireNormalWorktree();
    await git('--literal-pathspecs', '-C', end.root, 'add', '-A', '--', ...paths);
    const tree = await staged();
    if (!tree) throw new GitError(messages.nothingStaged);
    const selected = new Set(paths);
    const stagedPaths = await indexDiff('--name-only', '-z');
    if (stagedPaths.split('\0').filter(Boolean).some(path => !selected.has(path))) changed();
    await requireNormalWorktree();
    if (await ref() !== end.head || await staged() !== tree) changed();
    await git('commit', '--quiet', '-m', message);
    const summary = await git('log', '-1', '--format=%h%x00%s').catch(() => '');
    const [hash, actualSubject] = summary.split('\0');
    if (!signal.aborted) ui.notify(hash && actualSubject ? messages.autoSucceeded(hash, clean(redact(actualSubject))) : messages.commitSucceeded, 'info');
  }

  async function commit(message: string) {
    const state = await status();
    if (!state) return ui.notify(messages.noChanges, 'info');
    const name = await branch();
    const head = await revision();
    let tree = await staged();
    const check = async () => {
      if (await branch() !== name || await revision() !== head || await staged() !== tree) changed();
      if (recovering) await requireNormalWorktree();
    };
    if (!tree) {
      const rows = state.split('\n');
      const truncated = rows.length > 40 || state.length > 3000;
      const preview = truncated ? rows.slice(0, 40).join('\n').slice(0, 3000) + '\n' + messages.truncated : state;
      const details = truncated ? messages.stageAllTruncated : messages.stageAllDetails;
      if (!await confirm(messages.stageAll(name, rows.length), `${details}\n\n${preview}`)) return;
      const checkFiles = async () => {
        await check();
        if (await status() !== state) changed();
      };
      if (!await runApproved(checkFiles, () => git('add', '-A', '--', ':/'))) return;
      tree = await staged();
    }
    if (!tree) throw new GitError(messages.nothingStaged);
    const files = await git('-c', 'core.quotePath=false', 'diff', '--cached', '--name-status');
    const preview = clean(files).slice(0, 1800) + (files.length > 1800 ? '\n' + messages.truncated : '');
    if (await staged() !== tree) changed();
    if (!message) {
      const ai = messages.generateCommit;
      const manual = messages.manualCommit;
      const choice = await ui.select(messages.commitMethod(name, preview),
        [messages.cancel, ...(ctx.model ? [ai] : []), manual], { signal, timeout: 120000 });
      if (choice !== ai && choice !== manual) return;
      if (choice === ai) {
        ui.notify(messages.generatingCommit, 'info');
        message = await draft(ctx, files, signal, messages).catch(() => '');
        signal.throwIfAborted();
        if (!message) ui.notify(messages.generateFailed, 'warning');
      }
      message = (await ui.editor(messages.editCommit, message))?.trim() ?? '';
    }
    if (!message || signal.aborted) return;
    if (!await confirm(messages.confirmCommit(name), `${preview}\n\n${clean(message)}`)) return;
    if (await runApproved(check, () => git('commit', '-m', clean(message)))) ui.notify(messages.commitSucceeded, 'info');
  }

  async function publish(pr: boolean, arg: string) {
    const name = await branch();
    const head = await git('rev-parse', '--verify', 'HEAD');
    if (!pr && arg) throw new GitError(messages.pushUsage);
    let remote: string;
    try {
      remote = await git('remote', 'get-url', '--push', '--all', 'origin');
    } catch (error) {
      if (pr || !(error instanceof GitCommandError) || error.recovery !== 'configureOrigin') throw error;
      recovering = true;
      if (!await diagnose(ctx, ui, signal, error, messages, { allowedAction: 'configureOrigin' })) return;
      if (await branch() !== name || await git('rev-parse', 'HEAD') !== head) changed();
      const url = await initialize(ctx, ui, signal, '', messages, report, true);
      if (!url) return;
      remote = url;
    }
    if (remote.includes('\n')) throw new GitError(messages.multiplePushUrls);
    const check = async () => {
      if (await branch() !== name || await git('rev-parse', 'HEAD') !== head ||
          await git('remote', 'get-url', '--push', '--all', 'origin') !== remote) changed();
    };
    if (!pr) {
      if (!await confirm(messages.confirmPush, `${name} @ ${head.slice(0, 10)} → origin/${name}`)) return;
      const push = () => git('push', '--no-follow-tags', '--set-upstream', 'origin', `refs/heads/${name}:refs/heads/${name}`);
      if (await runApproved(check, push)) ui.notify(messages.pushSucceeded(name), 'info');
      return;
    }
    const slug = remote.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i)?.[1];
    if (!slug) throw new GitError(messages.prGithubOnly);
    if (await git('remote', 'get-url', 'origin') !== remote) throw new GitError(messages.readPushMismatch);
    const base = arg || (await ui.input(messages.baseBranch, 'main', { signal }))?.trim();
    if (!base) return;
    if (base.startsWith('-') || base === name) throw new GitError(messages.invalidBaseBranch);
    await git('check-ref-format', `refs/heads/${base}`);
    const title = (await ui.editor(messages.prTitle, clean(await git('log', '-1', '--format=%s'))))?.trim();
    if (!title || signal.aborted) return;
    const body = await ui.editor(messages.prBody, '');
    if (body === undefined || signal.aborted) return;
    if (!await confirm(messages.confirmPr(slug), `${name} → ${base}\n${clean(title)}\n${clean(body)}`)) return;
    await check();
    const ref = `refs/heads/${name}`;
    if (await git('ls-remote', '--heads', 'origin', ref) !== `${head}\t${ref}`) throw new GitError(messages.remoteHeadMismatch);
    const url = await run('gh', 'pr', 'create', '--repo', slug, '--base', base, '--head', name, '--title', title, '--body', body);
    ui.notify(url.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/)?.[0] ?? messages.prCreated, 'info');
  }
  async function configureIdentity(retry: boolean) {
    if (!await confirm(messages.configureIdentity, messages.identityDetails)) return;
    const opts = { signal, timeout: 120000 };
    const name = (await ui.input(messages.identityName, undefined, opts))?.trim();
    if (!name || signal.aborted) return;
    const email = (await ui.input(messages.identityEmail, undefined, opts))?.trim();
    if (!email || signal.aborted) return;
    if (name.length > 200 || /[<>\p{Cc}\p{Cf}]/u.test(name) || email.length > 254 ||
        !/^[^\s<>@\p{Cc}\p{Cf}]+@[^\s<>@\p{Cc}\p{Cf}]+$/u.test(email)) {
      throw new GitError(messages.invalidIdentity);
    }
    if (!await confirm(messages.saveIdentity, messages.saveIdentityDetails(name, email, retry))) return;
    await git('config', '--local', '--', 'user.name', name);
    await git('config', '--local', '--', 'user.email', email);
    await git('var', 'GIT_AUTHOR_IDENT');
    await git('var', 'GIT_COMMITTER_IDENT');
    if (!retry) ui.notify(messages.identitySaved, 'info');
    return true;
  }

  return { snapshot, autoCommit, commit, publish, report,
    init: async (url: string) => {
      await initialize(ctx, ui, signal, url, messages, async e => { await diagnose(ctx, ui, signal, e, messages, { allowContext: false }); });
    } };
}

export default function extension(pi: ExtensionAPI) {
  const messages = getMessages(resolveLocale());
  type Repo = ReturnType<typeof repo>;
  let active: { controller: AbortController; automatic: boolean } | undefined;
  let before: Awaited<ReturnType<Repo['snapshot']>> | undefined;
  let auto = false;
  async function perform(ctx: ExtensionContext, title: string | undefined, action: (r: Repo) => Promise<void>, automatic = false) {
    if (!ctx.hasUI) return;
    if (active) return ctx.ui.notify(messages.operationActive, 'warning');
    const controller = new AbortController();
    active = { controller, automatic };
    const signal = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
    try {
      await withGitWindow(ctx, title, signal, () => controller.abort(), messages, async ui => {
        const r = repo(pi, ctx, ui, signal, messages);
        if (automatic) {
          try { await action(r); }
          catch (e) {
            if (!signal.aborted) ui.notify(messages.autoFailed(e instanceof GitError ? e.message : messages.operationFailed), 'error');
          }
          return;
        }
        try {
          await action(r);
        } catch (e) {
          await r.report(e).catch(() => {
            if (!signal.aborted) ctx.ui.notify(messages.diagnosisIncomplete, 'warning');
          });
        }
      });
    } catch {
      if (!signal.aborted) ctx.ui.notify(messages.windowFailed, 'error');
    } finally {
      active = undefined;
    }
  }
  pi.on('session_shutdown', () => { active?.controller.abort(); before = undefined; });
  pi.on('before_agent_start', async (_, ctx) => {
    before = undefined;
    if (!auto || ctx.mode !== 'tui' || active) return;
    await perform(ctx, undefined, async r => {
      before = await r.snapshot().catch(e => {
        if (e instanceof GitCommandError && e.notRepository) return undefined;
        throw e;
      });
    }, true);
  });
  pi.on('agent_settled', async (event, ctx) => {
    const start = before;
    before = undefined;
    if (!start || event.aborted || !auto || ctx.mode !== 'tui') return;
    await perform(ctx, undefined, r => r.autoCommit(start), true);
  });
  pi.registerCommand('init', {
    description: messages.initDescription,
    handler: async (args, ctx) => {
      if (!ctx.isIdle()) return ctx.ui.notify(messages.agentBusy, 'warning');
      await perform(ctx, '/init', r => r.init(args.trim()));
    },
  });
  pi.registerCommand('git-auto', {
    description: messages.autoDescription,
    handler: async (_, ctx) => {
      if (ctx.mode !== 'tui') return ctx.ui.notify(messages.autoTuiOnly, 'warning');
      auto = !auto;
      if (!auto) {
        before = undefined;
        if (active?.automatic) active.controller.abort();
      }
      if (ctx.hasUI) ctx.ui.notify(auto ? messages.autoEnabled : messages.autoDisabled, 'info');
    },
  });
  for (const [name, description] of Object.entries({ commit: messages.commitDescription, push: messages.pushDescription, pr: messages.prDescription })) {
    pi.registerCommand(name, { description, handler: async (args, ctx) => {
      if (!ctx.isIdle()) return ctx.ui.notify(messages.agentBusy, 'warning');
      await perform(ctx, `/${name}`, r => name === 'commit' ? r.commit(args.trim()) : r.publish(name === 'pr', args.trim()));
    } });
  }
}
