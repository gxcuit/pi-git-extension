import type { Messages } from './i18n.ts';

export class GitError extends Error {}

export class GitCommandError extends GitError {
  readonly code: number | string;
  readonly notRepository: boolean;
  readonly identityRequired: boolean;
  constructor(message: string, code: number | string, notRepository = false, identityRequired = false) {
    super(message);
    this.code = code;
    this.notRepository = notRepository;
    this.identityRequired = identityRequired;
  }
}

export function gitOperation(args: string[]) {
  let i = 0;
  // Skip the global options used by this extension, not command arguments.
  while (args[i] === '-c' || args[i] === '--no-optional-locks') i += args[i] === '-c' ? 2 : 1;
  return args[i];
}

// Match known diagnostics, but never echo stdout/stderr: hooks and remotes can
// print arbitrary text, including credentials. Unknown or localized messages
// fall back to a command-specific hint and the exit code.
const missingIdentity = /Author identity unknown|Committer identity unknown|empty ident name|unable to auto-detect email address|no email was given and auto-detection is disabled/i;

function gitHint(messages: Messages, cmd: string, operation: string, output: string): string | undefined {
  if (/^spawn \S+ ENOENT\s*$/m.test(output)) return messages.spawnMissing(cmd);
  if (/^spawn \S+ (?:EACCES|EPERM)\s*$/m.test(output)) return messages.spawnDenied(cmd);
  if (cmd === 'gh' && /gh auth login|not logged in|GH_TOKEN|HTTP 401/i.test(output)) {
    return messages.ghAuth;
  }
  if (/detected dubious ownership|unsafe repository/i.test(output)) return messages.unsafeOwnership;
  if (/not a git repository|must be run in a work tree|not a git directory/i.test(output)) return messages.notRepo;
  if (/bad config line|bad boolean config value|invalid config file/i.test(output)) return messages.badConfig;
  if (/\.lock[’'"‘]?\s*:\s*File exists|another git process seems to be running/i.test(output)) return messages.locked;
  if (missingIdentity.test(output)) {
    return messages.missingIdentity;
  }
  if (/unmerged files|unmerged paths|fix conflicts and then commit/i.test(output)) return messages.conflicts;
  if (/gpg failed to sign|failed to sign the data|signing failed|no secret key|user\.signingkey needs to be set/i.test(output)) return messages.signingFailed;
  if (/ref HEAD is not a symbolic ref|HEAD does not point to a branch/i.test(output)) return messages.detachedHead;
  if (operation === 'rev-parse' && /needed a single revision|ambiguous argument ['‘]HEAD['’]/i.test(output)) return messages.unbornHead;
  if (/No such remote ['‘]?origin\b/i.test(output)) return messages.missingOrigin;
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(output)) return messages.hostKeyFailed;
  if (/Permission denied \(publickey|Authentication failed|could not read (?:Username|Password)|invalid username or token/i.test(output)) return messages.remoteAuthFailed;
  if (/Could not resolve host(?:name)?|Failed to connect|Connection (?:timed out|refused)|SSL certificate problem|TLS handshake/i.test(output)) return messages.connectionFailed;
  if (/\[rejected\].*(?:non-fast-forward|fetch first)|non-fast-forward updates were rejected/i.test(output)) return messages.nonFastForward;
  if (/protected branch|repository rule violations|\[remote rejected\]|permission .* denied to|write access to repository not granted|repository not found/i.test(output)) return messages.remoteRejected;
  if (/Permission denied|Operation not permitted|Read-only file system/i.test(output)) return messages.filesystemDenied;
  if (/No space left on device|Disk quota exceeded/i.test(output)) return messages.diskFull;
  if (operation === 'commit' && /nothing (?:added )?to commit|no changes added to commit/i.test(output)) return messages.nothingStagedHint;
  if (operation === 'commit' && /empty commit message/i.test(output)) return messages.emptyCommitMessage;
  return undefined;
}

export function commandFailure(messages: Messages, cmd: string, operation: string, code: number | string, output = '') {
  const hint = gitHint(messages, cmd, operation, output) ?? (operation === 'commit'
    ? messages.genericCommitHint
    : messages.genericCommandHint);
  const notRepository = cmd === 'git' && code === 128 && /^fatal: not a git repository\b/im.test(output);
  return new GitCommandError(messages.commandFailed(cmd, operation, code, hint), code, notRepository,
    cmd === 'git' && operation === 'commit' && missingIdentity.test(output));
}
