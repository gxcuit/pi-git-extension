# pi-git-extension

English · [简体中文](README.zh-CN.md)

Commit changes, push a branch, and open a GitHub pull request from [Pi](https://pi.dev/). Review each step in a floating window. The extension adds no tools for the model and keeps Git prompts and results out of the main conversation.

## Quick start

You need Git and Pi. The extension targets Pi 1.10.0. For pull requests, install [GitHub CLI](https://cli.github.com/) and sign in with `gh auth login`.

```sh
pi install npm:pi-git-extension
```

Restart Pi in your repository. If you're on a feature branch with changes and your GitHub remote is named `origin`, try these commands one at a time:

1. `/commit` — review the files, write a message or edit an AI draft, then confirm.
2. `/push` — check the branch and commit before pushing to `origin`.
3. `/pr main` — edit the title and description, then confirm the pull request against `main`.

> [!TIP]
> To try the extension for one run without saving it to your settings, start Pi with `pi -e npm:pi-git-extension`.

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

## Commands

| Command | What it does |
| --- | --- |
| `/init [URL]` | Initialize a repository if needed, then check or replace `origin`. Omit the URL to choose interactively. |
| `/commit [message]` | Review staged files and confirm a commit. Supply a message, e.g. `/commit fix: handle empty input`, to skip drafting and editing. |
| `/git-auto` | Toggle commit reminders. Enabled by default each time the extension loads. |
| `/push` | Push the current branch to the same name on `origin` and set its upstream. Never force-pushes. |
| `/pr [base]` | Create a GitHub pull request with `gh pr create`. Omit the base branch to enter it when prompted. |

In the Git window, use ↑/↓ to select, `Enter` to submit, and `Esc` to cancel or close a result. Use `Page Up` / `Page Down` to read long previews and `Shift+Enter` or `Ctrl+J` for a new line.

RPC uses the host's dialogs and supports manual commands only. Print and JSON modes do not run Git operations.

## What gets committed?

- **Something is staged:** Only staged changes go into the commit, including anything you staged before starting Pi. To commit selected hunks, run `git add -p` in a terminal first.
- **Nothing is staged:** The extension lists changes and asks before running `git add -A` across the entire repository. This includes untracked files unless Git ignores them. If the list exceeds 40 lines or 3,000 characters, stage files manually.

> [!IMPORTANT]
> Staging and committing are separate confirmations. Cancelling the commit leaves files staged. Check the branch and file list before confirming.

In interactive Pi, the extension compares Git status, staged changes, and file metadata before and after each agent run. If it detects changes, it offers to start the same commit flow. **Reminders never commit automatically.** Edits from other programs can trigger them too. Aborted runs, clean worktrees, and unchanged snapshots skip the prompt. With more than 500 changed files, use `/commit` manually.

## Set up a remote

Run `/init` at the project root. The remote repository must already exist. For example:

```text
/init https://github.com/org/repo.git
/init git@github.com:org/repo.git
/init ssh://git@git.example.com:2222/org/repo.git
```

New repositories start on `main`. Existing repositories keep their branch. Before changing `origin`, the extension runs `git ls-remote` and a dry-run push. If the project has no commits, it uses a disposable repository for the push check. It does not push, pull, merge, or commit in your project. Branch protection can still block a real push.

- **HTTPS:** Git tries existing credentials first. In interactive Pi, you can retry through the terminal or your credential manager. For GitHub, use a personal access token instead of an account password. In RPC, authenticate outside Pi first.
- **SSH:** Verify the host fingerprint in a terminal and load passphrase-protected keys with `ssh-add`. If the check fails, you can retry with a private key **path** such as `~/.ssh/id_ed25519`. A successful retry saves `core.sshCommand` locally for all SSH remotes in this repository.

A failed or cancelled check leaves `origin` unchanged but keeps any completed `git init`. Configure multiple URLs, separate push URLs, or URL rewrites in a terminal.

## Push and open a pull request

Use a named branch for commits and pushes. For `/pr`, the fetch and push URLs for `origin` must match and point to GitHub.com over HTTPS or SSH. Run `/push` first: the remote branch must have the same name and point to the same commit as your local branch.

The PR title defaults to the latest commit subject. You can edit both the title and description. `/pr` does not generate a title with AI, push changes, or merge the PR.

## Model requests and privacy

The extension uses the current Pi model in separate requests without tools. Your provider may charge for each request.

| When | What the extension sends |
| --- | --- |
| You choose an AI commit draft | The latest user request (first 1,200 characters), the end of the latest assistant reply (last six lines, up to 1,000 characters), and staged change types and paths (first 1,600 characters). No diff body, tool results, or thinking blocks. |
| A Git or GitHub CLI command fails unexpectedly | The command name, exit status, and a local hint. No raw output, arguments, commit contents, or chat history. You may be asked once for optional details. |

> [!WARNING]
> A handwritten message skips drafting, but errors can still trigger automatic diagnosis when a model is available. Redaction can miss secrets. Never paste credentials into Pi, URLs, or command arguments. Keep raw logs and repository URLs out of diagnostic replies.

## Language

Set `PI_GIT_LOCALE` when starting Pi to choose the language for dialogs and diagnostics:

```sh
PI_GIT_LOCALE=en pi
PI_GIT_LOCALE=zh-CN pi
```

If the override is missing or unsupported, the extension checks the first nonblank value of `LC_ALL`, `LC_MESSAGES`, and `LANG`. All Chinese locales, including `zh_CN.UTF-8`, use Simplified Chinese. English is the fallback. Commit drafts follow the latest user request's language when possible, otherwise the extension language.

## Troubleshooting

- **Missing Git identity:** Confirm your name and email to save them in this repository only, then retry `/commit`. Staged changes remain intact. The extension does not send these fields to the diagnostic model.
- **Model unavailable:** Write the message yourself or follow the local error hint. Diagnosis times out after 20 seconds per request and cannot run commands or retry operations.
- **Interrupted or timed-out operation:** Check `git status`, the remote branch, or the GitHub PR list before retrying.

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
