import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadExtension } from './load-extension.mjs';
import { KeybindingsManager, TUI_KEYBINDINGS } from '@earendil-works/pi-tui';

function setup(t, locale) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-init-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const remote = join(dir, 'remote.git');
  git('init', '--bare', '-q', remote);
  // Local transport shim: no network, keys or real SSH server needed.
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh
case "$*" in
  *require-key*) case "$*" in *IdentitiesOnly=yes*) ;; *) exit 1 ;; esac ;;
esac
case "$*" in
  *git-upload-pack*) exec git-upload-pack '${remote}' ;;
  *readonly*) exit 1 ;;
  *git-receive-pack*) exec git-receive-pack '${remote}' ;;
  *) exit 1 ;;
esac\n`, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = dir + ':' + path;
  t.after(() => { process.env.PATH = path; });
  const notices = [];
  const ctx = { cwd: dir, isIdle: () => true, hasUI: true, mode: 'tui', ui: {
    confirm: async () => true, notify: (text, level) => notices.push([text, level]),
  } };
  const commands = {};
  loadExtension({ on() {}, registerCommand(name, def) { commands[name] = args => def.handler(args, ctx); } }, locale);
  return { dir, remote, git, notices, ctx, ui: ctx.ui, init: commands.init };
}

test('init distinguishes unsafe ownership from a missing repository', async t => {
  const { dir, init, ui, notices } = setup(t);
  writeFileSync(join(dir, 'git'), "#!/bin/sh\nprintf '%s\\n' 'fatal: detected dubious ownership in repository' >&2\nexit 128\n", { mode: 0o700 });
  let prompted = false;
  ui.confirm = async () => { prompted = true; return true; };
  await init('git@host.invalid:org/example.git');
  assert.equal(prompted, false);
  assert.equal(existsSync(join(dir, '.git')), false);
  assert.match(notices.at(-1)[0], /所有权/);
});

test('fresh repo: checks both services, leaves local and remote refs empty', async t => {
  const { git, init, remote, notices } = setup(t);
  const url = 'git@host.invalid:org/example.git';
  await init(url);
  assert.match(notices.at(-1)[0], /预检通过/);
  assert.equal(git('remote', 'get-url', 'origin'), url);
  assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(git('for-each-ref'), '');
  assert.equal(git('--git-dir', remote, 'for-each-ref'), '');
});

test('English init uses the displayed choice to verify the existing origin', async t => {
  const { git, init, notices, ui } = setup(t, 'en');
  const url = 'git@host.invalid:org/example.git';
  git('init', '-q', '-b', 'work');
  git('remote', 'add', 'origin', url);
  ui.select = async (title, choices) => {
    assert.equal(title, 'Existing origin');
    assert.deepEqual(choices, ['Cancel', 'Check current URL', 'Change URL']);
    return choices[1];
  };
  await init('');
  assert.match(notices.at(-1)[0], /Read and push preflight checks passed/);
  assert.equal(git('remote', 'get-url', 'origin'), url);
  assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'work');
});

test('SSH retry verifies path, persists only local config, retains existing branch', async t => {
  const { dir, git, init, notices, ui } = setup(t);
  git('init', '-q', '-b', 'work');
  git('remote', 'add', 'origin', 'git@host.invalid:org/old.git');
  const key = join(dir, "key's file");
  writeFileSync(key, 'mock');
  ui.input = async () => key;
  const url = 'git@host.invalid:org/require-key.git';
  await init(url);
  assert.match(notices.at(-1)[0], /预检通过/);
  assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'work');
  assert.equal(git('remote', 'get-url', 'origin'), url);
  assert.match(git('config', '--local', 'core.sshCommand'), /IdentitiesOnly=yes/);
});

test('read-only remote: cancelling key selection preserves existing origin', async t => {
  const { git, init, ui, ctx } = setup(t);
  git('init', '-q', '-b', 'work');
  git('remote', 'add', 'origin', 'git@host.invalid:org/old.git');
  const flow = [];
  let diagnosticInput;
  ctx.model = {};
  ctx.modelRegistry = { complete: async (_, input) => {
    flow.push('diagnose');
    diagnosticInput = JSON.stringify(input);
    return { stopReason: 'stop', content: [{ type: 'text', text: '{"cause":"写权限不足","nextStep":"检查权限","needsContext":true}' }] };
  } };
  let prompt;
  ui.input = async title => { flow.push('input'); prompt = title; return undefined; };
  await init('ssh://git@host.invalid/org/readonly.git');
  assert.deepEqual(flow, ['diagnose', 'input']);
  assert.match(diagnosticInput, /git push 失败/);
  assert.doesNotMatch(diagnosticInput, /host.invalid|readonly/);
  assert.match(prompt, /可读取.*推送检查未通过/);
  assert.equal(git('remote', 'get-url', 'origin'), 'git@host.invalid:org/old.git');
});

test('HTTPS retry releases and restores TUI; Git handles authentication', async t => {
  const { init, dir, git, ui, notices } = setup(t);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'git'), `#!/bin/sh
case "$1 $2" in
  'ls-remote --'|'push --dry-run')
    if test "$GIT_TERMINAL_PROMPT" = 1; then exit 0; fi
    echo 'sensitive-error' >&2; exit 1 ;;
esac
exec '${realGit}' "$@"\n`, { mode: 0o700 });
  const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  t.after(() => { if (tty) Object.defineProperty(process.stdin, 'isTTY', tty); else delete process.stdin.isTTY; });
  const events = [];
  const tui = { terminal: { rows: 24 }, stop: () => events.push('stop'), start: () => events.push('start'), requestRender() {} };
  ui.custom = async (factory, options) => {
    if (!options?.overlay) {
      let ok;
      await factory(tui, null, null, result => { ok = result; });
      return ok;
    }
    return new Promise(resolve => {
      let timer;
      const panel = factory(tui, { fg: (_, text) => text }, new KeybindingsManager(TUI_KEYBINDINGS), () => {
        clearInterval(timer);
        panel.dispose();
        resolve();
      });
      t.after(() => clearInterval(timer));
      options.onHandle({ setHidden: hidden => events.push(hidden ? 'hide' : 'show') });
      timer = setInterval(() => {
        const screen = panel.render(85).join('\n');
        if (screen.includes('› 取消')) { panel.handleInput('\x1b[B'); panel.handleInput('\r'); }
        else if (screen.includes('Enter / Esc 关闭')) panel.handleInput('\r');
      }, 5);
    });
  };
  await init('https://host.invalid/org/repo.git');
  assert.deepEqual(events, ['hide', 'stop', 'start', 'show']);
  assert.equal(git('remote', 'get-url', 'origin'), 'https://host.invalid/org/repo.git');
  assert.doesNotMatch(JSON.stringify(notices), /sensitive-error/);
});

test('cancelled or credential-bearing URL: no repo, no credential output', async t => {
  const { init, dir, ui, notices } = setup(t);
  await init('https://user:private-value@host.invalid/repo');
  assert.equal(notices.at(-1)[1], 'error');
  assert.doesNotMatch(JSON.stringify(notices), /private-value/);
  ui.confirm = async () => false;
  await init('https://host.invalid/repo');
  assert.equal(existsSync(join(dir, '.git')), false);
});
