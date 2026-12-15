# pi-git-extension

English · [简体中文](README.zh-CN.md)

A Git extension for Pi 1.10.0. It uses slash commands and dialogs, registers no model tools, and adds no messages to the main conversation.

## Installation

Git is required. To create pull requests, also install GitHub CLI and sign in with `gh auth login`.

Once the package is published to npm, install it with:

```sh
pi install npm:pi-git-extension
```

You can also install directly from GitHub:

```sh
pi install git:github.com/gxcuit/pi-git-extension
```

By default, Pi saves the package in your user settings. For either source, add `-l` to install only for the target project. For example:

```sh
pi install git:github.com/gxcuit/pi-git-extension -l
```

Pi saves the project install in `.pi/settings.json` and loads it only after you trust the project. If you already have a local checkout of the extension, you can install from that directory instead:

```sh
pi install /path/to/pi-git-extension
```

Replace the path with the location of your checkout. Pi loads the extension from that location rather than copying it. After installing, restart Pi in the repository where you want to use it. Run `pi list` to check your installed packages.

### Try it without installing

From the repository where you want to use the extension, load it for one run:

```sh
pi -e /path/to/pi-git-extension
```

## Usage

| Command | Behavior |
| --- | --- |
| `/init [URL]` | Initialize a local Git repository and verify and configure `origin`. Omit the URL to enter one interactively or check an existing remote. |
| `/commit` | Choose an AI-generated or handwritten message, edit it, then confirm the commit. |
| `/commit fix: handle empty input` | Skip AI and go straight to preview and confirmation. |
| `/git-auto` | Toggle automatic commit reminders for this run. Reminders default to on again after a reload or in a new session. |
| `/push` | After confirmation, push the current branch to a branch of the same name on `origin` and set its upstream. Never force-pushes. |
| `/pr main` | Choose the target branch, edit the title and description, then confirm creation with `gh pr create`. Omit the branch to be prompted. |

### Language

At load time the extension checks `PI_GIT_LOCALE` first. If it is unset or unsupported, the first nonblank value of `LC_ALL`, `LC_MESSAGES`, and `LANG` is used. If that does not match a supported language, the extension uses English. Supported values include `en` and `zh-CN`, with regional forms such as `zh` and `zh_CN.UTF-8` also accepted. All Chinese locales use Simplified Chinese.

```sh
PI_GIT_LOCALE=en pi -e ./index.ts
PI_GIT_LOCALE=zh-CN pi -e ./index.ts
```

Run these examples from the extension directory. If the extension is installed, omit `-e ./index.ts` and start Pi from the target project. Restart Pi to switch languages. This setting covers the extension UI and AI diagnostics, not command names, paths, branches, handwritten messages, or Pi and Git's own UI. AI-generated commit messages follow the last user request's language when it can be determined, falling back to the extension language when it cannot.

### Git operation window

In interactive Pi, `/init`, `/commit`, `/push`, `/pr`, and automatic commit reminders open a floating window similar to [pi-btw](https://github.com/dbachelder/pi-btw). Prompts, AI diagnosis, and results stay in the window without opening a new terminal or Pi session. `/git-auto` remains an immediate toggle.

Use the arrow keys to select an option, `Enter` to confirm, and `Esc` to cancel the current prompt or close a result. Use `Page Up` / `Page Down` to page through long content, and `Shift+Enter` or `Ctrl+J` to insert a newline in a multiline editor. HTTPS authentication temporarily switches to the real terminal, then returns to the window. RPC uses the host's dialogs instead of the overlay.

### Initialize a project

Run `/init` from the project root. You can pass a repository URL without credentials:

```text
/init https://github.com/org/repo.git
/init git@github.com:org/repo.git
/init ssh://git@git.example.com:2222/org/repo.git
```

The remote repository must already exist. After confirmation, a new repository uses `main`; an existing repository keeps its current branch. The extension checks read access with `git ls-remote` and runs `git push --dry-run --no-verify` to check push access. With no local commits, it uses a temporary repository as the push source and removes it afterward. It does not actually push, pull, merge, or create a commit in your project. Server policies such as branch protection can still reject a real push.

- **HTTPS:** Existing credentials are tried first. On failure, you can confirm a retry in interactive Pi so Git or the system credential manager can prompt for your username and password or token. GitHub HTTPS uses personal access tokens rather than account passwords. Do not paste credentials into Pi, command arguments, or URLs. Your Git credential helper controls whether credentials are saved. For RPC, authenticate through your system first.
- **SSH:** The extension uses your SSH configuration and ssh-agent. If verification fails, you can specify an existing private key path (such as `~/.ssh/id_ed25519`) and confirm a retry. On success, the setting is saved as `core.sshCommand` in this repository only and applies to all of its SSH remotes. Verify the host fingerprint in a terminal first; use `ssh-add` beforehand for passphrase-protected keys.
- A failed or cancelled check does not replace `origin`; a completed local `git init` is retained. Handle multiple URLs, a separate push URL, URL rewrites, or a subdirectory of an existing repository in a terminal.

### Commit and publish

In interactive Pi, the extension compares Git status, staged changes, and file metadata between `before_agent_start` and `agent_settled`. It does not prompt after an aborted run, when the worktree is clean, or when no change is detected. It cannot distinguish agent changes from changes made in an external editor and does not scan repositories with more than 500 changed files. Use `/commit` manually if needed. RPC supports manual interactions only; print and JSON modes do not perform Git operations.

**Commit scope:** When there are already staged changes, only the index is committed, including files you staged manually. Otherwise, the extension previews the changes and runs `git add -A` across the repository only after you confirm. This includes untracked, non-ignored files. Cancelling later does not undo staging. For a partial commit, use `git add -p` in a terminal first. Review the branch and files and avoid concurrent edits. Named branches only.

**AI isolation:** When you choose AI generation, the extension calls the current model via `ctx.modelRegistry.complete` with a new session ID, a separate message list, and no tools. It does not switch the main Pi session or save a child session. Input includes only the generation instructions, the most recent user text on the branch (first 1,200 characters), the end of the latest assistant text (last six lines, up to 1,000 characters), and staged change types and paths (first 1,600 characters). It does not send thinking blocks, tool results, or the Git diff body. It attempts to redact common credential formats but cannot detect all sensitive data. Use a handwritten message if needed, including when model generation fails. Separate requests are billed by the model provider.

**Publishing:** `/pr` supports ordinary GitHub.com SSH and HTTPS `origin` URLs, with matching read and push addresses. Push to the branch of the same name first; the extension does not push or merge automatically. The default PR title is the last commit subject, without AI. If a push or PR request times out, check the remote state before retrying.

### Troubleshoot errors

For unexpected Git command failures, the extension shows a local hint, then makes an independent diagnosis request with the current model (up to 20 seconds per request). Expected probe results such as missing optional settings, and user cancellations, do not trigger diagnosis. The local hint is available even if the model is unavailable or fails. The model has no tools and cannot run commands or retry the operation.

Diagnostics send only the command name, exit status, and the extension's hint, not raw Git output, arguments, commit contents, or conversation history. If more information is needed, Pi may ask once; only details you submit are sent. Do not paste credentials, repository URLs, or raw logs. Separate requests are billed by the model provider.

If the commit identity is missing, Pi can prompt for a name and email and ask you to confirm saving them in this repository. They are not sent to the diagnostic model. After saving, run `/commit` again manually; staged changes are preserved. After an interruption or timeout, check what actually happened before retrying.

## Development

Use Node.js 22.13 or later. Run `npm ci`, `npm run check`, and `npm test`. Tests use disposable repositories and local bare remotes, with model and GitHub interactions mocked. They do not publish to external repositories.

### Publish to npm

The [Pi package catalog](https://pi.dev/packages) indexes public npm packages tagged `pi-package`. Installing from GitHub does not create a catalog listing.

After the development checks pass, use an npm account with publish access:

```sh
npm pack --dry-run
npm publish --access public
npm view pi-git-extension name version keywords --registry=https://registry.npmjs.org/
```

Once npm shows the release, search the Pi catalog for `pi-git-extension`. The catalog may take some time to pick up a new release.

## License

[MIT](LICENSE)
