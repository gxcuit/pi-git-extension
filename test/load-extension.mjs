import extension from '../index.ts';

// Locale is read synchronously at registration. Restore the caller's environment
// immediately so tests do not affect the locale of later tests or subprocesses.
export function loadExtension(pi, locale = 'zh-CN') {
  const previous = process.env.PI_GIT_LOCALE;
  try {
    process.env.PI_GIT_LOCALE = locale;
    extension(pi);
  } finally {
    if (previous === undefined) delete process.env.PI_GIT_LOCALE;
    else process.env.PI_GIT_LOCALE = previous;
  }
}
