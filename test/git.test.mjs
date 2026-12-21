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

function forbidAutoPrompts(ctx) {
  const calls = [];
  for (const name of ['confirm', 'select', 'input', 'editor', 'custom']) {
    ctx.ui[name] = async () => { calls.push(name); assert.fail(`Unexpected automatic ${name}`); };
  }
  return calls;
}

for (const [locale, result] of [['en', 'Auto-committed'], ['zh-CN', '已自动提交']]) {
  test(`auto-commit (${locale}) does no Git or model work by default or after disabling`, async t => {
    const { write, ctx, commands, descriptions, events, calls, notices } = setup(t, locale);
    const prompts = forbidAutoPrompts(ctx);
    let drafts = 0;
    ctx.model = {};
    ctx.modelRegistry.complete = async () => { drafts++; };
    assert.match(descriptions['git-auto'], locale === 'en' ? /off by default/ : /默认关闭/);
    await events.before_agent_start();
    write('before');
    await events.agent_settled();
    assert.deepEqual(notices, []);

    await commands['git-auto']();
    assert.match(notices.at(-1)[0], locale === 'en' ? /AI.*without confirmation/ : /AI.*无需确认/);
    await commands['git-auto']();
    await events.before_agent_start();
    write('after');
    await events.agent_settled();
    assert.deepEqual(calls, []);
    assert.equal(drafts, 0);
    assert.deepEqual(prompts, []);
  });

  test(`settled (${locale}): commits without prompts and sends one isolated draft request`, async t => {
    const { git, write, ctx, commands, events, notices } = setup(t, locale);
    const prompts = forbidAutoPrompts(ctx);
    await commands['git-auto']();
    notices.length = 0;
    let request;
    ctx.model = {};
    ctx.modelRegistry.complete = async (_, input, options) => {
      assert.equal(request, undefined);
      request = { input, options };
      return { stopReason: 'stop', content: [{ type: 'text', text: 'feat: add file' }] };
    };
    write('unrelated');
    await events.before_agent_start();
    write('a', 'new file contents');
    git('add', 'a'); // Staging by the agent must not exclude other files from the run.
    write(':(glob)*');
    await events.agent_settled();
    assert.equal(request.input.messages.length, 1);
    assert.ok(request.options.sessionId);
    const payload = JSON.stringify(request.input);
    assert.match(payload, /add file/);
    assert.doesNotMatch(payload, /old line|hidden|private-value|unrelated history|new file contents/);
    assert.equal(git('log', '-1', '--format=%s'), 'feat: add file');
    assert.equal(git('ls-tree', '--name-only', 'HEAD'), ':(glob)*\na');
    await events.agent_settled();
    await events.before_agent_start();
    await events.agent_settled();
    assert.equal(git('status', '--porcelain'), '?? unrelated');
    assert.deepEqual(prompts, []);
    assert.deepEqual(notices, [[`${result} ${git('rev-parse', '--short', 'HEAD')} · feat: add file`, 'info']]);
  });
}

test('auto-commit uses a localized fallback when the model fails, on repeated runs', async t => {
  const { git, write, ctx, commands, events, notices } = setup(t, 'zh-CN');
  const prompts = forbidAutoPrompts(ctx);
  await commands['git-auto']();
  notices.length = 0;
  ctx.model = {};
  ctx.modelRegistry.complete = async () => { throw new Error('private provider details'); };
  for (const text of ['new', 'changed']) {
    await events.before_agent_start();
    write('a', text);
    await events.agent_settled();
    assert.equal(git('show', 'HEAD:a'), text);
  }
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  assert.equal(git('log', '-1', '--format=%s'), 'chore: 更新项目文件');
  assert.deepEqual(prompts, []);
  assert.equal(notices.length, 2);
  assert.ok(notices.every(([text, level]) => text.startsWith('已自动提交 ') && level === 'info'));
});

test('auto-commit skips previously staged changes and edits to already dirty files', async t => {
  const { git, write, commands, events, notices, ctx } = setup(t, 'en');
  const prompts = forbidAutoPrompts(ctx);
  await commands['git-auto']();
  write('old'); git('add', 'old');
  await events.before_agent_start(); write('new'); await events.agent_settled();
  assert.equal(git('status', '--porcelain'), 'A  old\n?? new');
  git('rm', '--cached', '--', 'old');
  await events.before_agent_start(); write('old', 'edited'); await events.agent_settled();
  assert.equal(git('status', '--porcelain'), '?? new\n?? old');
  assert.deepEqual(prompts, []);
  assert.equal(notices.filter(([text]) => text.includes('Review and run /commit manually')).length, 2);
});

test('auto Git failure only reports the local error and never opens diagnostics or identity setup', async t => {
  const { git, write, commands, events, notices, ctx, pi } = setup(t, 'en');
  const prompts = forbidAutoPrompts(ctx);
  await commands['git-auto']();
  notices.length = 0;
  ctx.model = {};
  let drafts = 0;
  ctx.modelRegistry.complete = async () => {
    drafts++;
    return { stopReason: 'stop', content: [{ type: 'text', text: 'fix: update' }] };
  };
  const exec = pi.exec;
  pi.exec = (cmd, args, opts) => args[0] === 'commit' ? { code: 128, stderr: 'Author identity unknown\nprivate detail' } : exec(cmd, args, opts);
  await events.before_agent_start(); write('a'); await events.agent_settled();
  assert.equal(drafts, 1);
  assert.deepEqual(prompts, []);
  assert.equal(notices.length, 1);
  assert.match(notices[0][0], /^Auto-commit did not finish: git commit failed \(128\).*user\.name/);
  assert.doesNotMatch(notices[0][0], /private detail/);
  assert.equal(git('status', '--porcelain'), 'A  a');
});

test('repository changes during drafting prevent auto-staging', async t => {
  const { git, write, ctx, commands, events, notices } = setup(t, 'en');
  await commands['git-auto']();
  ctx.model = {};
  ctx.modelRegistry.complete = async () => { write('other'); throw new Error('offline'); };
  await events.before_agent_start(); write('a'); await events.agent_settled();
  assert.match(notices.at(-1)[0], /repository state changed/);
  assert.equal(git('status', '--porcelain'), '?? a\n?? other');
});

test('session shutdown cancels automatic drafting before staging', async t => {
  const { git, write, ctx, commands, events, notices } = setup(t, 'en');
  await commands['git-auto']();
  ctx.model = {};
  ctx.modelRegistry.complete = async (_, input, { signal }) => { events.session_shutdown(); signal.throwIfAborted(); };
  await events.before_agent_start(); write('a'); await events.agent_settled();
  assert.equal(notices.length, 1); // Only the toggle result.
  assert.equal(git('status', '--porcelain'), '?? a');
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
  await events.before_agent_start(); write('a'); await events.agent_settled(); // Off by default.
  await commands['git-auto'](); await events.before_agent_start(); write('b'); await events.agent_settled({ aborted: true });
  await events.before_agent_start(); write('c'); await commands['git-auto'](); await events.agent_settled();
  ctx.hasUI = false; await commands.commit('test'); ctx.hasUI = true;
  ctx.ui.confirm = async () => false;
  await commands.commit('test');
  assert.equal(git('status', '--porcelain'), '?? a\n?? b\n?? c');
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
  assert.deepEqual(notices.at(-1), ['Automatic commits are only available in the interactive terminal.', 'warning']);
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

function diagnosticAnswer(needsContext = false, action) {
  return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({
    cause: '可能是仓库策略拒绝。', nextStep: '检查失败是否只发生在这个仓库。', needsContext, action,
  }) }] };
}

function chooseRecovery(ctx, action, onRequest) {
  const requests = [];
  ctx.model = {};
  ctx.modelRegistry.complete = async (_, input) => {
    requests.push(JSON.parse(input.messages[0].content[0].text));
    onRequest?.();
    return diagnosticAnswer(false, action);
  };
  return requests;
}

for (const locale of ['en', 'zh-CN']) {
  test(`large manual commit (${locale}) previews count, supports cancel and stages all only on approval`, async t => {
    const { git, write, ctx, commands } = setup(t, locale);
    const count = locale === 'en' ? 41 : 20;
    const files = Array.from({ length: count }, (_, i) => 'file-' + String(i).padStart(2, '0') + (count === 20 ? 'x'.repeat(155) : ''));
    for (const file of files) write(file);
    const prompts = [];
    ctx.ui.confirm = async (title, body) => { prompts.push([title, body]); return false; };
    await commands.commit('test');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0][0], locale === 'en' ? /41 files/ : /20 个文件/);
    assert.match(prompts[0][1], locale === 'en' ? /Partial preview/ : /只显示部分清单/);
    assert.ok(prompts[0][1].includes(files[0]));
    assert.ok(!prompts[0][1].includes(files.at(-1)));
    assert.equal(git('diff', '--cached', '--name-only'), '');
    ctx.ui.confirm = async () => true;
    await commands.commit('test');
    assert.deepEqual(git('ls-tree', '--name-only', 'HEAD').split('\n'), files);
  });

  test(`AI identity repair (${locale}) confirms local settings and retries the original commit once`, async t => {
    const { git, write, ctx, commands, notices, pi } = setup(t, locale);
    write('a'); git('add', 'a'); write('other');
    const exec = pi.exec, commits = [], confirmations = [];
    pi.exec = (cmd, args, opts) => {
      if (args[0] === 'commit') {
        commits.push(args);
        if (commits.length === 1) return { code: 128, stderr: 'Author identity unknown' };
      }
      return exec(cmd, args, opts);
    };
    const requests = chooseRecovery(ctx, 'configureIdentity');
    const answers = ['Private Name', 'private@example.invalid'];
    ctx.ui.input = async () => answers.shift();
    ctx.ui.confirm = async (_, body) => { confirmations.push(body); return true; };
    await commands.commit('approved subject');
    assert.deepEqual(requests.map(r => r.allowedAction), ['configureIdentity']);
    assert.doesNotMatch(JSON.stringify(requests), /Private Name|private@example.invalid|approved subject/);
    assert.match(confirmations.at(-1), locale === 'en' ? /retry the approved commit/ : /重试刚才确认的提交/);
    assert.equal(commits.length, 2);
    assert.deepEqual(commits[1], commits[0]);
    assert.equal(git('log', '-1', '--format=%s:%ae'), 'approved subject:private@example.invalid');
    assert.equal(git('status', '--porcelain'), '?? other');
    assert.equal(notices.at(-1)[1], 'info');
  });
}

test('changed paths outside the preview block stage-all', async t => {
  const { git, write, ctx, commands, notices } = setup(t, 'en');
  for (let i = 0; i < 50; i++) write('a' + i);
  ctx.ui.confirm = async () => { write('zz'); return true; };
  await commands.commit('test');
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.match(notices.at(-1)[0], /repository state changed/);
});

test('temporary Git index lock: retry only after the lock owner releases it', async t => {
  const { ctx, git, write, commands, calls } = setup(t, 'en');
  write('a'); write('.git/index.lock');
  const requests = chooseRecovery(ctx, 'retry', () => rmSync(join(ctx.cwd, '.git/index.lock')));
  await commands.commit('once');
  assert.deepEqual(requests.map(r => r.allowedAction), ['retry']);
  assert.equal(calls.filter(([, op]) => op === 'add').length, 2);
  assert.equal(git('log', '-1', '--format=%s'), 'once');
});

test('AI cannot replay a commit with a changed index or after cancellation', async t => {
  const { ctx, git, write, commands, notices, pi, events } = setup(t, 'en');
  write('a'); git('add', 'a');
  const exec = pi.exec;
  let attempts = 0;
  pi.exec = (cmd, args, opts) => {
    if (args[0] !== 'commit') return exec(cmd, args, opts);
    attempts++;
    return { code: 128, stderr: "fatal: Unable to create '.git/index.lock': File exists." };
  };
  chooseRecovery(ctx, 'retry', () => { write('other'); git('add', 'other'); });
  await commands.commit('test');
  assert.match(notices.at(-1)[0], /repository state changed/);
  chooseRecovery(ctx, 'retry', () => events.session_shutdown());
  await commands.commit('test');
  assert.equal(attempts, 2);
  assert.equal(git('diff', '--cached', '--name-only'), 'a\nother');
});

test('push recovery uses the verified origin setup and a separate push confirmation', async t => {
  const { git, write, commands, ctx, calls } = setup(t, 'zh-CN');
  write('a'); git('add', 'a'); git('commit', '-qm', 'first');
  git('init', '--bare', '-q', '.git/local.git');
  write('.git/test-ssh', `case "$*" in
    *git-upload-pack*) exec git-upload-pack .git/local.git ;;
    *git-receive-pack*) exec git-receive-pack .git/local.git ;;
    *) exit 1 ;;
  esac`);
  git('config', 'core.sshCommand', 'sh .git/test-ssh');
  const url = 'git@host.invalid:private/project.git';
  const requests = chooseRecovery(ctx, 'configureOrigin');
  const prompts = [];
  ctx.ui.input = async () => url;
  ctx.ui.confirm = async (title, body) => { prompts.push([title, body]); return prompts.length === 1; };
  await commands.push();
  assert.deepEqual(requests.map(r => r.allowedAction), ['configureOrigin']);
  assert.doesNotMatch(JSON.stringify(requests), /host.invalid|private\/project/);
  assert.equal(git('remote', 'get-url', 'origin'), url);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1][0], /推送当前分支/);
  assert.ok(!calls.some(([, op]) => op === 'push'));
  assert.equal(git('--git-dir=.git/local.git', 'for-each-ref'), '');

  git('remote', 'remove', 'origin');
  ctx.ui.confirm = async () => true;
  await commands.push();
  assert.equal(git('--git-dir=.git/local.git', 'rev-parse', 'refs/heads/feature'), git('rev-parse', 'HEAD'));
  assert.equal(calls.filter(([, op]) => op === 'push').length, 1);
});

test('AI retries the exact push once, never diagnoses the retry or sends raw errors', async t => {
  const { git, write, commands, ctx, pi, notices } = setup(t, 'en');
  write('a'); git('add', 'a'); git('commit', '-qm', 'first');
  git('remote', 'add', 'origin', '.git/local.git');
  const exec = pi.exec, pushes = [];
  pi.exec = (cmd, args, opts) => {
    if (args[0] !== 'push') return exec(cmd, args, opts);
    pushes.push(args);
    return { code: 128, stderr: "fatal: unable to access 'https://invalid/secret-repo': Could not resolve host: private-host" };
  };
  const requests = chooseRecovery(ctx, 'retry');
  await commands.push();
  assert.deepEqual(requests.map(r => r.allowedAction), ['retry']);
  assert.equal(pushes.length, 2);
  assert.deepEqual(pushes[0], pushes[1]);
  assert.equal(notices.at(-1)[1], 'error');
  assert.doesNotMatch(JSON.stringify([notices, requests]), /secret-repo|private-host|local.git/);
});

test('wrong AI actions, rejected pushes, and changed destinations cannot trigger a retry', async t => {
  const { git, write, commands, ctx, pi, notices } = setup(t, 'zh-CN');
  write('a'); git('add', 'a'); git('commit', '-qm', 'first');
  git('remote', 'add', 'origin', '.git/local.git');
  const exec = pi.exec;
  let attempts = 0;
  pi.exec = (cmd, args, opts) => {
    if (args[0] !== 'push') return exec(cmd, args, opts);
    attempts++;
    return attempts === 1 ? { code: 1, stderr: '! [rejected] feature -> feature (non-fast-forward)' }
      : { code: 128, stderr: 'ssh: Could not resolve hostname example: no such host' };
  };
  const rejected = chooseRecovery(ctx, 'retry');
  await commands.push();
  assert.equal(rejected[0].allowedAction, undefined);
  chooseRecovery(ctx, 'git push --force');
  await commands.push();
  chooseRecovery(ctx, 'retry', () => git('remote', 'set-url', 'origin', '.git/other.git'));
  await commands.push();
  assert.equal(attempts, 3);
  assert.match(notices.at(-1)[0], /仓库状态已变化/);
});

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
