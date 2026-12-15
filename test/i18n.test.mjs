import test from 'node:test';
import assert from 'node:assert/strict';
import { getMessages, resolveLocale } from '../i18n.ts';

const cases = [
  [{}, 'en'],
  [{ LANG: 'C.UTF-8' }, 'en'],
  [{ LANG: 'ja_JP.UTF-8' }, 'en'],
  [{ LANG: 'zh_CN.UTF-8' }, 'zh-CN'],
  [{ LANG: 'zh-Hant-TW' }, 'zh-CN'],
  [{ LANG: 'en_US.UTF-8', LC_MESSAGES: 'zh_CN' }, 'zh-CN'],
  [{ LANG: 'zh_CN', LC_ALL: 'C', LC_MESSAGES: 'zh_CN' }, 'en'],
  [{ LANG: 'zh_CN', LC_ALL: ' ', LC_MESSAGES: 'en_GB' }, 'en'],
  [{ LANG: 'zh_CN', PI_GIT_LOCALE: 'en' }, 'en'],
  [{ LC_ALL: 'C', PI_GIT_LOCALE: ' ZH-cn ' }, 'zh-CN'],
  [{ LANG: 'zh_CN', PI_GIT_LOCALE: 'fr' }, 'zh-CN'],
];

test('locale resolution honors the override, POSIX priority, and English fallback', () => {
  for (const [env, locale] of cases) assert.equal(resolveLocale(env), locale, JSON.stringify(env));
});

test('both catalogs have the same keys and retain untranslated Git data', () => {
  const en = getMessages('en');
  const zh = getMessages('zh-CN');
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  assert.equal(en.pushSucceeded('feature/修复'), 'Pushed to origin/feature/修复');
  assert.equal(zh.pushSucceeded('feature/修复'), '已推送 origin/feature/修复');
});
