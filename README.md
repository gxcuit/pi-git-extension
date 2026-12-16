# pi-git-extension

[![npm](https://img.shields.io/npm/v/pi-git-extension?style=flat-square)](https://www.npmjs.com/package/pi-git-extension)
[![Pi](https://img.shields.io/badge/Pi-1.10.0-555?style=flat-square)](https://pi.dev/)

English · [简体中文](README.zh-CN.md)

Run `/commit`, `/push`, and `/pr` without leaving Pi. Review the files and commit message in a floating window, then decide what to publish. Git prompts and results stay out of your chat.

## Quick start

With [Pi](https://pi.dev/) and Git installed, run this in your terminal:

```sh
pi install npm:pi-git-extension
```

Restart Pi in a repository with uncommitted changes. To try the extension for one session instead, run `pi -e npm:pi-git-extension`.

<details>
<summary>Project-only, GitHub, and local installs</summary>

Pi installs packages for your user by default. For a project-only install, run this in the target repository:

```sh
pi install npm:pi-git-extension -l
```

Pi reads the package entry in `.pi/settings.json` only after you trust the project. You can also install from GitHub or load a local checkout in place:

```sh
pi install git:github.com/gxcuit/pi-git-extension
```

```sh
pi install /path/to/pi-git-extension
```

Use `pi list` to check installed packages. To test a checkout just once, run `pi -e /path/to/pi-git-extension` from your project.
</details>

### From a change to a pull request

Suppose you're on `fix/empty-input` and want to open a PR against `main`. Enter these commands **one at a time in Pi**:

| Command | What to review |
| --- | --- |
| `/commit fix: handle empty input` | Check the branch, files, and message. Use `/commit` alone to write a message or edit an AI draft. |
| `/push` | Confirm the push to `origin/fix/empty-input`. This sets the upstream and never force-pushes. |
| `/pr main` | Edit the title and description, then confirm. The title defaults to the latest commit subject. Omit `main` to enter a target branch interactively. |

For `/pr`, install [GitHub CLI](https://cli.github.com/) and run `gh auth login`. The fetch and push URLs for `origin` must match and use GitHub.com over HTTPS or SSH. The remote branch must match your local branch name and commit. `/pr` never pushes or merges for you.

> [!TIP]
> Use ↑/↓ to select and `Enter` to submit. Press `Esc` to cancel or close the result, `Page Up` / `Page Down` to scroll, and `Shift+Enter` or `Ctrl+J` for a new line.

## Choose what to commit

On a named branch, `/commit` uses whatever is already staged. For example, to commit the fix but leave unrelated edits for later, run `git add -p` in a terminal, then return to Pi and run `/commit`.

If nothing is staged, Pi shows the file list and asks before running `git add -A` across the repository. This includes untracked files that Git doesn't ignore. If the list exceeds 40 lines or 3,000 characters, stage changes manually.

> [!IMPORTANT]
> Staging and committing are separate steps. Cancelling the commit leaves the files staged.

### Turn reminders on or off

Run `/git-auto` to toggle reminders. They start enabled each time the extension loads. After an agent run, Pi may offer to commit changes, but **it never commits automatically**.

<details>
<summary>How reminders work and which modes support them</summary>

Interactive Pi compares Git status, staged changes, and file metadata before and after the run. Edits from other programs count too. Aborted runs, clean worktrees, and unchanged snapshots skip the prompt. With more than 500 changed files, use `/commit` manually.

RPC uses the host's dialogs for manual commands only. Print and JSON modes do not run Git operations.

</details>

## Connect a remote

Run `/init` at the project root to check an existing `origin` or enter a new URL. If needed, Pi initializes the local repository. Create the remote repository first.

<details>
<summary>URL examples, access checks, and HTTPS or SSH authentication</summary>

```text
/init https://github.com/org/repo.git
/init git@github.com:org/repo.git
/init ssh://git@git.example.com:2222/org/repo.git
```

New repositories start on `main`. Existing repositories keep their branch. Before changing `origin`, the extension runs `git ls-remote` and a dry-run push. If the project has no commits, it uses a disposable repository for the push check. It does not push, pull, merge, or commit in your project. Branch protection can still block a real push.

- **HTTPS:** Git tries existing credentials first. In interactive Pi, you can retry through the terminal or your credential manager. For GitHub, use a personal access token instead of an account password. In RPC, authenticate outside Pi first.
- **SSH:** Verify the host fingerprint in a terminal and load passphrase-protected keys with `ssh-add`. If the check fails, you can retry with a private key **path** such as `~/.ssh/id_ed25519`. A successful retry saves `core.sshCommand` locally for all SSH remotes in this repository.

A failed or cancelled check leaves `origin` unchanged but keeps any completed `git init`. Configure multiple URLs, separate push URLs, or URL rewrites in a terminal.

</details>

## What goes to the model?

The extension registers no model tools. It makes separate requests to Pi's current model, which your provider may bill individually.

| When | What the extension sends |
| --- | --- |
| You choose an AI commit draft | The latest user request (first 1,200 characters), the end of the latest assistant reply (last six lines, up to 1,000 characters), and staged change types and paths (first 1,600 characters). No diff body, tool results, or thinking blocks. |
| A Git or GitHub CLI command fails unexpectedly | The command name, exit status, and a local hint. No raw output, arguments, commit contents, or chat history. You may be asked once for optional details. |

> [!WARNING]
> A handwritten message skips drafting, but errors can still trigger automatic diagnosis when a model is available. Redaction can miss secrets. Never paste credentials into Pi, URLs, or command arguments. Keep raw logs and repository URLs out of diagnostic replies.

## Language and troubleshooting

Set `PI_GIT_LOCALE` when starting Pi to choose the language for dialogs and diagnostics:

```sh
PI_GIT_LOCALE=en pi
PI_GIT_LOCALE=zh-CN pi
```

If the override is missing or unsupported, the extension checks the first nonblank value of `LC_ALL`, `LC_MESSAGES`, and `LANG`. All Chinese locales, including `zh_CN.UTF-8`, use Simplified Chinese. English is the fallback. Commit drafts follow the latest user request's language when possible, otherwise the extension language.

<details>
<summary>Troubleshooting</summary>

- **Missing Git identity:** Confirm your name and email to save them in this repository only, then retry `/commit`. Staged changes remain intact. The extension does not send these fields to the diagnostic model.
- **Model unavailable:** Write the message yourself or follow the local error hint. Diagnosis times out after 20 seconds per request and cannot run commands or retry operations.
- **Interrupted or timed-out operation:** Check `git status`, the remote branch, or the GitHub PR list before retrying.

</details>

## Development

From the extension checkout, use Node.js 22.19.0 or later:

```sh
npm ci
npm run check
npm test
npm pack --dry-run
pi -e ./index.ts
```

Tests use temporary repositories and local bare remotes. They mock model and GitHub interactions and do not publish to external repositories.

## Acknowledgements

Thanks to everyone in the [LINUX DO](https://linux.do/) community for sharing their knowledge and experience.
