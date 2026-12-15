import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import extension from '../index.ts';

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-git-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (file, text = 'first') => writeFileSync(join(cwd, file), text);
  git('init', '-q', '-b', 'feature');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.org');
  git('config', 'commit.gpgsign', 'false');
  const commands = {}, events = {}, notices = [], calls = [];
  const pi = {
    registerCommand(name, def) { commands[name] = args => def.handler(args ?? '', ctx); },
    on(name, cb) { events[name] = data => cb(data ?? {}, ctx); },
    exec(cmd, args, options) {
      calls.push([cmd, ...args]);
      return new Promise(resolve => execFile(cmd, args, options, (err, stdout) => resolve({ code: err?.code ?? 0, stdout })));
    },
  };
  const ctx = { cwd, mode: 'tui', hasUI: true, isIdle: () => true,
    ui: { confirm: async () => true, notify: (...a) => notices.push(a), editor: async (_, s) => s, select: async (_, choices) => choices[1] },
    sessionManager: { getBranch: () => [
      { role: 'user', content: 'unrelated history' }, { role: 'user', content: 'add file\npassword=private-value' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'old line\n1\n2\n3\n4\n5\n6' }] },
    ].map(message => ({ type: 'message', message })) },
    model: {}, modelRegistry: {},
  };
  extension(pi);
  return { git, write, commands, events, ctx, notices, calls, pi };
}

test('settled: new isolated request, filtered context, no repeat for unchanged files', async t => {
  const { git, write, ctx, events } = setup(t);
  let request;
  ctx.modelRegistry.complete = async (_, input, options) => {
    request = { input, options };
    return { stopReason: 'stop', content: [{ type: 'text', text: 'feat: add file' }] };
  };
  write('a', 'before');
  await events.before_agent_start();
  write('a', 'new file contents');
  await events.agent_settled();
  assert.equal(request.input.messages.length, 1);
  assert.ok(request.options.sessionId);
  const payload = JSON.stringify(request.input);
  assert.match(payload, /add file/);
  assert.doesNotMatch(payload, /old line|hidden|private-value|unrelated history|new file contents/);
  assert.equal(git('log', '-1', '--format=%s'), 'feat: add file');
  write('b');
  await events.before_agent_start();
  await events.agent_settled();
  assert.equal(git('status', '--porcelain'), '?? b');
});

test('manual message commits only index and supports local origin push', async t => {
  const { git, write, commands } = setup(t);
  write('a'); git('add', 'a'); write('b');
  await commands.commit('fix: literal $(false)');
  assert.equal(git('status', '--porcelain'), '?? b');
  assert.equal(git('log', '-1', '--format=%s'), 'fix: literal $(false)');
  git('init', '--bare', '-q', '.git/local.git');
  git('remote', 'add', 'origin', '.git/local.git');
  await commands.push();
  assert.equal(git('rev-parse', 'origin/feature'), git('rev-parse', 'HEAD'));
});

test('aborted, disabled, rejected and noninteractive paths never stage', async t => {
  const { git, write, commands, ctx, events } = setup(t);
  await events.before_agent_start(); write('a'); await events.agent_settled({ aborted: true });
  await commands['git-auto'](); await events.before_agent_start(); write('b'); await events.agent_settled();
  ctx.hasUI = false; await commands.commit('test'); ctx.hasUI = true;
  ctx.ui.confirm = async () => false;
  await commands.commit('test');
  assert.equal(git('status', '--porcelain'), '?? a\n?? b');
});

test('shutdown cancels in-flight model generation without committing', async t => {
  const { ctx, write, git, commands, events, calls } = setup(t);
  write('a'); git('add', 'a');
  ctx.modelRegistry.complete = async (_, input, { signal }) => {
    events.session_shutdown();
    signal.throwIfAborted();
  };
  await commands.commit();
  assert.ok(!calls.some(([, op]) => op === 'commit'));
  assert.equal(git('status', '--porcelain'), 'A  a');
});

test('failed generation falls back; changed index blocks confirmed commit', async t => {
  const { ctx, write, git, commands, notices } = setup(t);
  write('a'); git('add', 'a');
  ctx.modelRegistry.complete = async () => { throw Error('private-value'); };
  ctx.ui.editor = async () => 'custom';
  ctx.ui.confirm = async () => { write('a', 'edited'); git('add', 'a'); return true; };
  await commands.commit();
  assert.deepEqual(notices.map(n => n[1]), ['info', 'warning', 'error']);
  assert.doesNotMatch(JSON.stringify(notices), /private-value/);
  assert.equal(git('status', '--porcelain'), 'A  a');
});

test('PR checks remote head and passes reviewed fields to gh without a shell', async t => {
  const { git, write, commands, pi, ctx, notices } = setup(t);
  write('a'); git('add', 'a'); git('commit', '-qm', 'new feature');
  git('remote', 'add', 'origin', 'git@github.com:user/repo.git');
  const original = pi.exec;
  let gh;
  pi.exec = async (cmd, args, opts) => {
    if (cmd === 'gh') { gh = args; return { code: 0, stdout: 'https://github.com/user/repo/pull/1' }; }
    if (args[0] === 'ls-remote') return { code: 0, stdout: git('rev-parse', 'HEAD') + '\trefs/heads/feature' };
    return original(cmd, args, opts);
  };
  ctx.ui.confirm = async () => false; await commands.pr('main'); assert.equal(gh, undefined);
  ctx.ui.confirm = async () => true; await commands.pr('main');
  assert.deepEqual(gh, ['pr','create','--repo','user/repo','--base','main','--head','feature','--title','new feature','--body','']);
  assert.match(notices.at(-1)[0], /pull\/1/);
});
