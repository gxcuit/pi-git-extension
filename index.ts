import { createHash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

import { GitError, GitCommandError, commandFailure, gitOperation } from './git-errors.ts';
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

async function diagnose(ctx: ExtensionContext, ui: GitUI, signal: AbortSignal, error: GitCommandError, messages: Messages, allowContext = true) {
  signal.throwIfAborted();
  ui.notify(error.message, 'error');
  if (!ctx.model) return; // The local diagnostic and any built-in recovery still work offline.
  const model = ctx.model;
  ui.notify(messages.diagnosing, 'info');
  const ask = async (context?: string) => {
    try {
      const result = await ctx.modelRegistry.complete(model, {
        systemPrompt: messages.diagnosticPrompt,
        messages: [{ role: 'user', timestamp: Date.now(), content: [{ type: 'text',
          text: JSON.stringify({ diagnostic: error.message, context }) }] }],
      }, { sessionId: randomUUID(), cacheRetention: 'none', maxTokens: 500,
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) });
      if (result.stopReason !== 'stop') return;
      const text = result.content.filter(p => p.type === 'text').map(p => p.text).join('').trim();
      const answer = JSON.parse(text.replace(/^```(?:json)?\s*\n([\s\S]*)\n```$/i, '$1'));
      if (typeof answer?.cause !== 'string' || typeof answer.nextStep !== 'string' || typeof answer.needsContext !== 'boolean') return;
      const cause = clean(redact(answer.cause)).slice(0, 400);
      const nextStep = clean(redact(answer.nextStep)).slice(0, 550);
      if (cause && nextStep) return { cause, nextStep, needsContext: answer.needsContext };
    } catch { /* no provider errors or raw content in the UI */ }
  };
  const show = (answer: Awaited<ReturnType<typeof ask>>) => {
    signal.throwIfAborted();
    if (answer) ui.notify(messages.diagnosticAdvice(answer.cause, answer.nextStep), 'info');
    else ui.notify(messages.diagnosticUnavailable, 'warning');
  };
  const answer = await ask();
  show(answer);
  if (!allowContext || error.identityRequired || !answer?.needsContext) return;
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
    if (r.code !== 0) throw commandFailure(messages, cmd, operation, r.code, `${r.stderr}\n${r.stdout}`);
    return r.stdout.trimEnd();
  }
  const git = (...args: string[]) => run('git', ...args);
  const status = () => git('--no-optional-locks', 'status', '--porcelain=v1', '-uall', '--ignore-submodules=dirty');
  const branch = () => git('symbolic-ref', '--short', 'HEAD');
  const confirm = (title: string, body: string) => ui.confirm(title, body, { signal, timeout: 120000 });
  const changed = () => { throw new GitError(messages.repoChanged); };

  async function snapshot() {
    // Include changes to already dirty/untracked files without reading their contents.
    const state = await git('--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall', '--no-renames', '--ignore-submodules=dirty');
    if (!state) return '';
    const rows = state.split('\0').filter(Boolean);
    if (rows.length > 500) throw new GitError(messages.snapshotTooManyFiles);
    const root = await git('rev-parse', '--show-toplevel');
    const hash = createHash('sha256').update(state).update(await git('diff', '--cached', '--raw', '--no-abbrev'));
    for (const row of rows) {
      const stat = await lstat(join(root, row.slice(3)), { bigint: true }).catch(() => undefined);
      hash.update(`${stat?.mtimeNs}:${stat?.size};`);
    }
    return hash.digest('hex');
  }

  async function commit(message: string, automatic = false) {
    const state = await status();
    if (!state) return ui.notify(messages.noChanges, 'info');
    const name = await branch();
    const staged = () => git('diff', '--cached', '--raw', '--no-abbrev', '-z');
    let tree = await staged();
    if (!tree) {
      if (state.length > 3000 || state.split('\n').length > 40) throw new GitError(messages.stageManually);
      if (!await confirm(messages.stageAll(name), `${state}\n\n${messages.stageAllDetails}`)) return;
      if (await status() !== state || await branch() !== name) changed();
      await git('add', '-A', '--', ':/');
      tree = await staged();
    }
    if (!tree) throw new GitError(messages.nothingStaged);
    const files = await git('-c', 'core.quotePath=false', 'diff', '--cached', '--name-status');
    const preview = clean(files).slice(0, 1800) + (files.length > 1800 ? '\n' + messages.truncated : '');
    if (await staged() !== tree) changed();
    if (!message) {
      const ai = messages.generateCommit;
      const manual = messages.manualCommit;
      const choice = await ui.select((automatic ? messages.changesDetected : '') + messages.commitMethod(name, preview),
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
    if (await branch() !== name || await staged() !== tree) changed();
    await git('commit', '-m', clean(message));
    ui.notify(messages.commitSucceeded, 'info');
  }

  async function publish(pr: boolean, arg: string) {
    const name = await branch();
    const head = await git('rev-parse', '--verify', 'HEAD');
    const remote = await git('remote', 'get-url', '--push', '--all', 'origin');
    if (remote.includes('\n')) throw new GitError(messages.multiplePushUrls);
    const check = async () => {
      if (await branch() !== name || await git('rev-parse', 'HEAD') !== head ||
          await git('remote', 'get-url', '--push', '--all', 'origin') !== remote) changed();
    };
    if (!pr) {
      if (arg) throw new GitError(messages.pushUsage);
      if (!await confirm(messages.confirmPush, `${name} @ ${head.slice(0, 10)} → origin/${name}`)) return;
      await check();
      await git('push', '--no-follow-tags', '--set-upstream', 'origin', `refs/heads/${name}:refs/heads/${name}`);
      ui.notify(messages.pushSucceeded(name), 'info');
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
  async function configureIdentity() {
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
    if (!await confirm(messages.saveIdentity, messages.saveIdentityDetails(name, email))) return;
    await git('config', '--local', '--', 'user.name', name);
    await git('config', '--local', '--', 'user.email', email);
    await git('var', 'GIT_AUTHOR_IDENT');
    await git('var', 'GIT_COMMITTER_IDENT');
    ui.notify(messages.identitySaved, 'info');
  }

  return { snapshot, commit, publish, configureIdentity,
    init: (url: string) => initialize(ctx, ui, signal, url, messages, e => diagnose(ctx, ui, signal, e, messages, false)) };
}

export default function extension(pi: ExtensionAPI) {
  const messages = getMessages(resolveLocale());
  let active: AbortController | undefined;
  let before: string | undefined;
  let auto = true;
  async function perform(ctx: ExtensionContext, title: string | undefined, action: (r: ReturnType<typeof repo>) => Promise<void>) {
    if (!ctx.hasUI) return;
    if (active) return ctx.ui.notify(messages.operationActive, 'warning');
    const controller = active = new AbortController();
    const signal = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
    try {
      await withGitWindow(ctx, title, signal, () => controller.abort(), messages, async ui => {
        const r = repo(pi, ctx, ui, signal, messages);
        const report = async (e: unknown) => {
          if (signal.aborted) return;
          if (e instanceof GitCommandError) await diagnose(ctx, ui, signal, e, messages);
          else ui.notify(e instanceof GitError ? e.message : messages.operationFailed, 'error');
        };
        try {
          try {
            await action(r);
          } catch (e) {
            await report(e);
            if (!signal.aborted && e instanceof GitCommandError && e.identityRequired) await r.configureIdentity();
          }
        } catch (e) {
          // Recovery can itself fail. Diagnose once, but do not recursively re-enter recovery.
          if (!signal.aborted) {
            await report(e).catch(() => {
              if (!signal.aborted) ui.notify(messages.diagnosisIncomplete, 'warning');
            });
          }
        }
      });
    } catch {
      if (!signal.aborted) ctx.ui.notify(messages.windowFailed, 'error');
    } finally {
      active = undefined;
    }
  }
  const snapshot = (r: ReturnType<typeof repo>) => r.snapshot().catch(e => {
    if (e instanceof GitCommandError && e.notRepository) return undefined;
    throw e;
  });
  pi.on('session_shutdown', () => { active?.abort(); before = undefined; });
  pi.on('before_agent_start', async (_, ctx) => {
    before = undefined;
    if (auto && ctx.mode === 'tui' && !active) {
      await perform(ctx, undefined, async r => { before = await snapshot(r); });
    }
  });
  pi.on('agent_settled', async (event, ctx) => {
    const start = before;
    before = undefined;
    if (start === undefined || event.aborted || !auto || ctx.mode !== 'tui') return;
    let changed = false;
    await perform(ctx, undefined, async r => {
      const end = await snapshot(r);
      changed = Boolean(end && start !== end);
    });
    if (changed) await perform(ctx, messages.autoTitle, r => r.commit('', true));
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
      auto = !auto;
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
