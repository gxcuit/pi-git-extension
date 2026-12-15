import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadExtension } from './load-extension.mjs';

function setup(t, locale) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-git-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (file, text = 'first') => writeFileSync(join(cwd, file), text);
  git('init', '-q', '-b', 'feature');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.org');
  git('config', 'commit.gpgsign', 'false');
  const commands = {}, descriptions = {}, events = {}, notices = [], calls = [];
  const pi = {
    registerCommand(name, def) {
      descriptions[name] = def.description;
      commands[name] = args => def.handler(args ?? '', ctx);
    },
    on(name, cb) { events[name] = data => cb(data ?? {}, ctx); },
    exec(cmd, args, options) {
      calls.push([cmd, ...args]);
      return new Promise(resolve => execFile(cmd, args, options, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr })));
    },
  };
  const ctx = { cwd, mode: 'tui', hasUI: true, isIdle: () => true,
    ui: { confirm: async () => true, input: async () => undefined, notify: (...a) => notices.push(a), editor: async (_, s) => s, select: async (_, choices) => choices[1] },
    sessionManager: { getBranch: () => [
      { role: 'user', content: 'unrelated history' }, { role: 'user', content: 'add file\npassword=private-value' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'old line\n1\n2\n3\n4\n5\n6' }] },
    ].map(message => ({ type: 'message', message })) },
    modelRegistry: {},
  };
  loadExtension(pi, locale);
  return { git, write, commands, descriptions, events, ctx, notices, calls, pi };
}

test('settled: new isolated request, filtered context, no repeat for unchanged files', async t => {
  const { git, write, ctx, events } = setup(t);
  let request;
  ctx.model = {};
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
  ctx.model = {};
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
  ctx.model = {};
  ctx.modelRegistry.complete = async () => { throw Error('private-value'); };
  ctx.ui.editor = async () => 'custom';
  ctx.ui.confirm = async () => { write('a', 'edited'); git('add', 'a'); return true; };
  await commands.commit();
  assert.deepEqual(notices.map(n => n[1]), ['info', 'warning', 'error']);
  assert.doesNotMatch(JSON.stringify(notices), /private-value/);
  assert.equal(git('status', '--porcelain'), 'A  a');
});

test('missing Git identity reports repository-local setup and preserves the index', async t => {
  const { git, write, commands, notices, pi } = setup(t);
  write('a'); git('add', 'a');
  const exec = pi.exec;
  pi.exec = (cmd, args, options) => args[0] === 'commit'
    ? exec(cmd, ['-c', 'user.name=', ...args], options)
    : exec(cmd, args, options);
  await commands.commit('test');
  assert.match(notices.at(-1)[0], /git commit 失败 \(128\).*git config --local user\.name.*user\.email/);
  assert.equal(git('status', '--porcelain'), 'A  a');
});

test('missing origin and an unborn branch have distinct hints', async t => {
  const { git, write, commands, notices } = setup(t);
  await commands.push();
  assert.match(notices.at(-1)[0], /首次提交/);
  write('a'); git('add', 'a'); git('commit', '-qm', 'first');
  await commands.push();
  assert.match(notices.at(-1)[0], /未配置 origin/);
});

test('same exit code can yield different hints; termination is handled first', async t => {
  const { git, write, commands, notices, pi } = setup(t);
  write('a'); git('add', 'a');
  const exec = pi.exec;
  for (const [result, hint] of [
    [{ code: 128, stderr: "fatal: Unable to create '.git/index.lock': File exists." }, /Git 锁/],
    [{ code: 128, stderr: 'fatal: Committing is not possible because you have unmerged files.' }, /未解决的冲突/],
    [{ code: 128, stderr: 'error: gpg failed to sign the data' }, /签名失败/],
    [{ code: 143, killed: true, stderr: 'Author identity unknown' }, /超时或中断/],
    [{ code: 143, killed: true, truncated: true, stderr: 'Author identity unknown' }, /输出超过/],
  ]) {
    pi.exec = (cmd, args, options) => args[0] === 'commit' ? result : exec(cmd, args, options);
    await commands.commit('test');
    assert.equal(notices.at(-1)[1], 'error');
    assert.match(notices.at(-1)[0], hint);
  }
  assert.equal(git('status', '--porcelain'), 'A  a');
});

test('unknown subprocess errors never echo hook output or commit arguments', async t => {
  const { git, write, commands, notices, pi } = setup(t);
  write('a'); git('add', 'a');
  const exec = pi.exec;
  pi.exec = (cmd, args, options) => args[0] === 'commit'
    ? { code: 1, stderr: 'hook rejected: arbitrary-sensitive-value', stdout: args.at(-1) }
    : exec(cmd, args, options);
  await commands.commit('private commit text');
  assert.match(notices.at(-1)[0], /git commit 失败 \(1\).*提交钩子/);
  assert.doesNotMatch(notices.at(-1)[0], /arbitrary-sensitive-value|private commit text/);
});

test('English RPC localizes commands, commit prompts, and diagnostics without changing Git data', async t => {
  const { git, write, commands, descriptions, ctx, notices, pi } = setup(t, 'en');
  ctx.mode = 'rpc';
  ctx.ui.custom = () => assert.fail('RPC must not open an overlay');
  assert.deepEqual(Object.keys(descriptions).sort(), ['commit', 'git-auto', 'init', 'pr', 'push']);
  assert.match(descriptions.commit, /confirm a commit/);
  await commands['git-auto']();
  assert.deepEqual(notices.at(-1), ['Commit reminders disabled', 'info']);
  write('a'); git('add', 'a');
  ctx.model = {};
  const requests = [];
  ctx.modelRegistry.complete = async (_, request) => {
    requests.push(request);
    return { stopReason: 'stop', content: [{ type: 'text', text: requests.length === 1
      ? 'fix: 保留原文'
      : '{"cause":"A hook may have rejected the commit.","nextStep":"Check the commit hook.","needsContext":false}' }] };
  };
  ctx.ui.select = async (title, choices) => {
    assert.match(title, /feature · Commit staged changes only/);
    assert.deepEqual(choices, ['Cancel', 'Generate commit message', 'Write manually']);
    return choices[1];
  };
  ctx.ui.confirm = async (title, body) => {
    assert.equal(title, 'Commit to feature?');
    assert.match(body, /fix: 保留原文/);
    return true;
  };
  const exec = pi.exec;
  pi.exec = (cmd, args, opts) => args[0] === 'commit'
    ? { code: 1, stderr: 'private hook output' }
    : exec(cmd, args, opts);
  await commands.commit();
  assert.equal(requests.length, 2);
  assert.match(requests[0].messages[0].content[0].text, /language of the last user request/);
  assert.match(requests[1].systemPrompt, /with text in English/);
  assert.match(requests[1].messages[0].content[0].text, /git commit failed \(1\)/);
  assert.doesNotMatch(JSON.stringify(requests[1]), /private hook output|保留原文/);
  assert.match(notices.at(-1)[0], /AI diagnosis: .*\nNext step: /);
  assert.equal(git('status', '--porcelain'), 'A  a');
});

function diagnosticAnswer(needsContext = false) {
  return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({
    cause: '可能是仓库策略拒绝。', nextStep: '检查失败是否只发生在这个仓库。', needsContext,
  }) }] };
}

test('AI diagnoses an unknown failure without logs and asks for optional context once', async t => {
  const { git, write, commands, notices, pi, ctx } = setup(t);
  write('a'); git('add', 'a');
  const exec = pi.exec;
  let attempts = 0;
  pi.exec = (cmd, args, options) => {
    if (args[0] !== 'commit') return exec(cmd, args, options);
    attempts++;
    return { code: 1, stderr: 'arbitrary-hook-secret', stdout: args.at(-1) };
  };
  ctx.model = {};
  const requests = [], prompts = [];
  ctx.modelRegistry.complete = async (_, input, options) => {
    requests.push([input, options]);
    return diagnosticAnswer(true);
  };
  ctx.ui.input = async title => { prompts.push(title); return '仅在这个仓库复现\npassword=do-not-send'; };
  await commands.commit('private commit text');
  assert.equal(requests.length, 2);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /将发送给 AI/);
  assert.notEqual(requests[0][1].sessionId, requests[1][1].sessionId);
  assert.match(JSON.stringify(requests[0][0]), /git commit 失败/);
  assert.doesNotMatch(JSON.stringify(requests), /arbitrary-hook-secret|private commit text|unrelated history|do-not-send/);
  assert.match(JSON.stringify(requests[1][0]), /仅在这个仓库复现/);
  assert.match(notices.at(-1)[0], /AI 排查建议/);
  assert.equal(attempts, 1);
  assert.equal(git('status', '--porcelain'), 'A  a');
});

test('AI diagnoses missing identity; confirmed inputs stay local and commit is not retried', async t => {
  const { git, write, commands, notices, pi, ctx } = setup(t);
  write('a'); git('add', 'a');
  const exec = pi.exec;
  let attempts = 0;
  pi.exec = (cmd, args, options) => {
    if (args[0] === 'commit') {
      attempts++;
      return exec(cmd, ['-c', 'user.name=', ...args], options);
    }
    return exec(cmd, args, options);
  };
  ctx.model = {};
  const requests = [], answers = ['Private Local Name', 'private@example.invalid'];
  ctx.modelRegistry.complete = async (_, input) => { requests.push(input); return diagnosticAnswer(true); };
  ctx.ui.input = async () => answers.shift();
  await commands.commit('test');
  assert.equal(requests.length, 1);
  assert.match(JSON.stringify(requests), /Git 提交身份缺失/);
  assert.doesNotMatch(JSON.stringify(requests), /Private Local Name|private@example.invalid/);
  assert.equal(git('config', '--local', 'user.name'), 'Private Local Name');
  assert.equal(git('config', '--local', 'user.email'), 'private@example.invalid');
  assert.equal(attempts, 1);
  assert.equal(git('status', '--porcelain'), 'A  a');
  assert.match(notices.at(-1)[0], /重新运行 \/commit/);
});

test('provider errors preserve the local hint and do not expose the provider error', async t => {
  const { commands, ctx, notices } = setup(t);
  ctx.model = {};
  ctx.modelRegistry.complete = async () => { throw new Error('sensitive-provider-error'); };
  await commands.push();
  assert.match(notices[0][0], /首次提交/);
  assert.match(notices.at(-1)[0], /AI 暂时未能/);
  assert.doesNotMatch(JSON.stringify(notices), /sensitive-provider-error/);
});

test('cancelling AI diagnosis leaves no follow-up prompts or stale operation', async t => {
  const { commands, events, ctx, notices } = setup(t);
  ctx.model = {};
  ctx.modelRegistry.complete = async (_, input, { signal }) => {
    events.session_shutdown();
    assert.equal(signal.aborted, true);
    return diagnosticAnswer(true);
  };
  let prompts = 0;
  ctx.ui.input = async () => { prompts++; };
  await commands.push();
  assert.equal(prompts, 0);
  assert.doesNotMatch(JSON.stringify(notices), /AI 排查建议/);
  ctx.model = undefined;
  await commands.push();
  assert.match(notices.at(-1)[0], /首次提交/);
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
