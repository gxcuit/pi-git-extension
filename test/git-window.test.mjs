import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { visibleWidth, KeybindingsManager, TUI_KEYBINDINGS } from '@earendil-works/pi-tui';
import { withGitWindow } from '../git-window.ts';
import { getMessages } from '../i18n.ts';

const zh = getMessages('zh-CN');
const en = getMessages('en');

function host() {
  let panel, renders = 0;
  const hidden = [];
  const tui = { terminal: { rows: 16 }, requestRender() { renders++; } };
  const theme = { fg: (_, text) => text };
  const keys = new KeybindingsManager(TUI_KEYBINDINGS);
  const ctx = { mode: 'tui', ui: {
    custom(factory, options) {
      if (!options?.overlay) return Promise.resolve('from terminal');
      return new Promise(resolve => {
        panel = factory(tui, theme, keys, result => { resolve(result); panel.dispose(); });
        panel.focused = true;
        options.onHandle({ setHidden: value => hidden.push(value) });
      });
    },
  } };
  return { ctx, hidden, renders: () => renders,
    render: (width = 52) => panel.render(width), key: data => panel.handleInput(data) };
}

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail('timed out waiting for overlay state');
}

test('overlay keeps confirmation, text entry and result together', async () => {
  const h = host(), ctrl = new AbortController();
  let confirmed, input, result;
  const work = withGitWindow(h.ctx, '/commit', ctrl.signal, () => ctrl.abort(), zh, async ui => {
    confirmed = await ui.confirm('提交到 main？', '中文文件名'.repeat(80));
    input = await ui.input('Git 提交姓名');
    result = await ui.editor('编辑提交信息', 'fix: 描述');
    ui.notify('提交成功。');
  });
  await waitFor(() => h.render().join().includes('提交到 main？'));
  assert.match(h.render().join(), /› 取消/);
  assert.ok(h.render(23).every(line => visibleWidth(line) <= 23));
  assert.match(h.render().join(), /PgUp\/PgDn/);
  h.key('\x1b[6~');
  assert.match(h.render().join(), /PgUp\/PgDn 2\//);
  h.key('\x1b[B'); h.key('\r');
  await waitFor(() => h.render().join().includes('Git 提交姓名'));
  h.key('林'); h.key('\r');
  await waitFor(() => h.render().join().includes('编辑提交信息'));
  h.key('\n'); h.key('改'); h.key('\r');
  await waitFor(() => h.render().join().includes('提交成功。') && h.render().join().includes('关闭'));
  h.key('\x1b');
  await work;
  assert.equal(confirmed, true);
  assert.equal(input, '林');
  assert.equal(result, 'fix: 描述\n改');
  assert.ok(h.renders() > 0);
});

test('English overlay displays localized choices and keeps cancel as the default', async () => {
  const h = host(), ctrl = new AbortController();
  let approved;
  const work = withGitWindow(h.ctx, '/push', ctrl.signal, () => ctrl.abort(), en, async ui => {
    approved = await ui.confirm('Push the current branch?', 'origin');
  });
  await waitFor(() => h.render().join().includes('› Cancel'));
  assert.match(h.render().join(), /Confirm/);
  assert.match(h.render().join(), /Enter confirm · Esc cancel/);
  h.key('\r');
  await waitFor(() => h.render().join().includes('Enter / Esc close'));
  h.key('\r');
  await work;
  assert.equal(approved, false);
});

test('overlay hides around terminal authentication and cancels an unfinished operation', async () => {
  const h = host(), ctrl = new AbortController();
  let auth, cancelled = false;
  const work = withGitWindow(h.ctx, '/init', ctrl.signal, () => ctrl.abort(), zh, async ui => {
    auth = await ui.custom(() => ({ render: () => [], invalidate() {} }));
    try { await delay(5000, undefined, { signal: ctrl.signal }); }
    catch { cancelled = ctrl.signal.aborted; }
  });
  await waitFor(() => auth !== undefined);
  assert.deepEqual(h.hidden, [true, false]);
  assert.equal(auth, 'from terminal');
  h.key('\x1b');
  await work;
  assert.equal(cancelled, true);
});

test('closing a dismissed confirmation never approves it, RPC uses original UI', async () => {
  const h = host(), ctrl = new AbortController();
  let approved;
  const work = withGitWindow(h.ctx, '/push', ctrl.signal, () => ctrl.abort(), zh, async ui => {
    approved = await ui.confirm('推送？', 'origin');
  });
  await waitFor(() => h.render().join().includes('推送？'));
  h.key('\x1b');
  await waitFor(() => h.render().join().includes('关闭'));
  h.key('\r');
  await work;
  assert.equal(approved, false);
  const ui = {};
  await withGitWindow({ mode: 'rpc', ui }, '/init', ctrl.signal, () => ctrl.abort(), en, async scoped => assert.equal(scoped, ui));
});
