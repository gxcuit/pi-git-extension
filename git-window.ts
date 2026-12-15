import type { ExtensionContext, ExtensionUIContext, Theme } from '@earendil-works/pi-coding-agent';
import { CURSOR_MARKER, Editor, Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
  type Focusable, type KeybindingsManager, type OverlayHandle, type TUI } from '@earendil-works/pi-tui';

import type { Messages } from './i18n.ts';

export type GitUI = Pick<ExtensionUIContext, 'select' | 'confirm' | 'input' | 'editor' | 'notify' | 'custom'>;
type DialogOptions = Parameters<GitUI['confirm']>[2];
type Level = 'info' | 'warning' | 'error';
type Prompt = {
  title: string;
  body?: string;
  choices?: string[];
  field?: Input | Editor;
  finish(value?: string): void;
};

const plain = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, c => c === '\n' ? c : ' ');

class GitWindow implements Focusable {
  focused = false;
  private complete = false;
  handle?: OverlayHandle;
  private notices: { text: string; level: Level }[] = [];
  private prompt?: Prompt;
  private selected = 0;
  private page = 0;

  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keys: KeybindingsManager;
  private readonly title: string;
  private readonly signal: AbortSignal;
  private readonly cancel: () => void;
  private readonly close: () => void;
  private readonly messages: Messages;

  constructor(tui: TUI, theme: Theme, keys: KeybindingsManager, title: string, signal: AbortSignal,
    cancel: () => void, close: () => void, messages: Messages) {
    this.tui = tui;
    this.theme = theme;
    this.keys = keys;
    this.title = title;
    this.signal = signal;
    this.cancel = cancel;
    this.close = close;
    this.messages = messages;
  }

  get capturesViewportInput() { return true; }

  finish() {
    this.complete = true;
    if (!this.signal.aborted) this.tui.requestRender();
  }

  notify(text: string, level: Level = 'info') {
    this.notices = [...this.notices.slice(-19), { text: plain(text).slice(0, 2000), level }];
    if (!this.prompt) this.page = 0;
    this.tui.requestRender();
  }

  ask(state: Omit<Prompt, 'finish'>, opts?: DialogOptions): Promise<string | undefined> {
    const signal = opts?.signal ? AbortSignal.any([this.signal, opts.signal]) : this.signal;
    if (signal.aborted) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const finish = (answer?: string) => {
        if (this.prompt?.finish !== finish) return;
        this.prompt = undefined;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.page = 0;
        this.tui.requestRender();
        resolve(answer);
      };
      const abort = () => finish();
      const timer = opts?.timeout ? setTimeout(abort, opts.timeout) : undefined;
      if (state.field) state.field.onSubmit = finish;
      this.prompt = { ...state, finish };
      this.selected = 0;
      this.page = 0;
      signal.addEventListener('abort', abort, { once: true });
      this.tui.requestRender();
    });
  }

  asUI(host: GitUI): GitUI {
    return {
      notify: (text, level) => this.notify(text, level),
      select: (title, choices, opts) => this.ask({ title, choices }, opts),
      confirm: async (title, body, opts) => await this.ask({ title, body, choices: [this.messages.cancel, this.messages.confirm] }, opts) === this.messages.confirm,
      input: (title, placeholder, opts) => this.ask({ title, field: new Input({ placeholder: plain(placeholder ?? ''),
        placeholderStyle: text => this.theme.fg('dim', text) }) }, opts),
      editor: (title, prefill) => {
        const field = new Editor(this.tui, {
          borderColor: text => this.theme.fg('border', text),
          selectList: { selectedPrefix: s => s, selectedText: s => s, description: s => s, scrollInfo: s => s, noMatch: s => s },
        });
        field.setText(plain(prefill ?? ''));
        return this.ask({ title, field });
      },
      // /init HTTPS credentials belong to the real terminal, not to this window.
      custom: async (factory, options) => {
        this.handle?.setHidden(true);
        try { return await host.custom(factory, options); }
        finally { if (!this.signal.aborted) this.handle?.setHidden(false); }
      },
    };
  }

  invalidate() { this.prompt?.field?.invalidate(); }
  dispose() {
    this.prompt?.finish();
    if (!this.complete && !this.signal.aborted) this.cancel();
  }

  handleInput(data: string) {
    const p = this.prompt;
    const key = (name: 'up' | 'down' | 'confirm' | 'cancel') => this.keys.matches(data, `tui.select.${name}`);
    if (key('cancel')) {
      if (p) p.finish();
      else if (this.complete) this.close();
      else this.cancel();
    } else if (matchesKey(data, 'pageUp') || matchesKey(data, 'pageDown')) {
      this.page = Math.max(0, this.page + (matchesKey(data, 'pageUp') ? -1 : 1));
    } else if (p?.field) {
      p.field.handleInput(data);
    } else if (p?.choices?.length) {
      if (key('up')) this.selected = (this.selected + p.choices.length - 1) % p.choices.length;
      if (key('down')) this.selected = (this.selected + 1) % p.choices.length;
      if (key('confirm')) p.finish(p.choices[this.selected]);
    } else if (this.complete && key('confirm')) this.close();
    this.tui.requestRender();
  }

  render(width: number): string[] {
    if (width < 6) return [truncateToWidth('Git', width)];
    const w = width - 4;
    const p = this.prompt;
    const theme = this.theme;
    const wrap = (text: string) => wrapTextWithAnsi(plain(text), w);
    const row = (text: string) => {
      const content = visibleWidth(text) > w ? truncateToWidth(text, w) : text;
      return `${theme.fg('border', '│')} ${content}${' '.repeat(Math.max(0, w - visibleWidth(content)))} ${theme.fg('border', '│')}`;
    };
    const border = (left: string, right: string) => theme.fg('border', `${left}${'─'.repeat(width - 2)}${right}`);
    let controls = p?.choices?.map((choice, i) => i === this.selected ? theme.fg('accent', `› ${choice}`) : `  ${choice}`) ?? [];
    const height = Math.max(5, this.tui.terminal.rows - 2);
    if (p?.field) {
      p.field.focused = this.focused;
      const field = p.field.render(w);
      const limit = Math.max(1, height - 5);
      const cursor = field.findIndex(line => line.includes(CURSOR_MARKER));
      controls = field.slice(Math.max(0, cursor - limit + 1), Math.max(0, cursor - limit + 1) + limit);
    }
    if (controls.length > height - 5) controls = [controls[this.selected] ?? controls[0]];
    const transcript = this.notices.flatMap(({ text, level }) => wrap(text).map(line => theme.fg(level === 'info' ? 'text' : level, line)));
    const body = p ? [...wrap(p.title).map(line => theme.fg('accent', line)), ...(p.body ? wrap(p.body) : []), ...transcript.slice(-6)] : transcript;
    const room = Math.max(1, Math.min(18, height - controls.length - 4));
    const maxPage = Math.max(0, Math.ceil(body.length / room) - 1);
    this.page = Math.min(this.page, maxPage);
    const offset = this.page * room;
    const instructions = p?.field instanceof Editor ? this.messages.editorKeys
      : p?.choices ? this.messages.choiceKeys : p ? this.messages.inputKeys
        : this.complete ? this.messages.closeKeys : this.messages.cancelKeys;
    const footer = maxPage ? this.messages.pagination(this.page + 1, maxPage + 1, instructions) : instructions;
    return [border('╭', '╮'), row(theme.fg('accent', `Git · ${this.title}`)),
      ...(body.length ? body.slice(offset, offset + room) : [theme.fg('dim', this.complete ? this.messages.operationDone : this.messages.working)]).map(row),
      ...controls.map(row), row(theme.fg('dim', footer)), border('╰', '╯')];
  }
}

export async function withGitWindow(ctx: ExtensionContext, title: string | undefined, signal: AbortSignal,
  cancel: () => void, messages: Messages, run: (ui: GitUI) => Promise<void>) {
  if (!title || ctx.mode !== 'tui' || typeof ctx.ui.custom !== 'function') return run(ctx.ui);
  let view: GitWindow | undefined;
  let close: (() => void) | undefined;
  let task: Promise<void> | undefined;
  const onAbort = () => close?.();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await ctx.ui.custom<void>((tui, theme, keys, done) => {
      close = () => done();
      view = new GitWindow(tui, theme, keys, title, signal, cancel, close, messages);
      if (signal.aborted) close();
      return view;
    }, { overlay: true, overlayOptions: { anchor: 'top-center', width: '90%', maxHeight: '100%', margin: { top: 1 } },
      onHandle: handle => {
        const panel = view!;
        panel.handle = handle;
        task = Promise.resolve().then(async () => {
          if (!signal.aborted) await run(panel.asUI(ctx.ui));
        }).catch(() => {
          if (!signal.aborted) panel.notify(messages.windowOperationFailed, 'error');
        }).finally(() => panel.finish());
      } });
  } finally {
    signal.removeEventListener('abort', onAbort);
    await task;
  }
}
