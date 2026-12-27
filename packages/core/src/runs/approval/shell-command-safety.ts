/**
 * Pure, deterministic classification for `shell` / `user_computer_shell` commands and
 * `browser_run` scripts.
 *
 * Design:
 * - Safe read-only inspection commands (trusted executable paths, benign env vars, no redirections,
 *   no unresolved shell expansions/substitutions, no dangerous flags, no sensitive credential path
 *   reads) take the fast path (ungated, 0 LLM calls).
 * - Everything else (writes, deletes, network calls, scripts, package installs, unknown binaries,
 *   redirections, subshells, globs/expansions, sensitive path reads) is consequential and routes
 *   through Ask / Auto Review / saved rules.
 * - Catastrophic commands (`rm -rf /`, `mkfs`, fork bombs, raw disk writes, `chmod -R 777 /`) are
 *   hard-blocked in every mode, including Never ask, even behind transparent wrappers like `env` or
 *   `sudo`.
 * - Broad interpreters/wrappers (`bash`, `sh`, `python`, `node`, `eval`, `sudo`, `docker run`,
 *   `npm run`, etc.) and execution-changing flags (`git -c`, unsafe env assignments, relative paths)
 *   cannot be saved as or matched by standing `Always allow` command rules.
 */

import type { TokenizedSegment } from "./shell-command-lexer.js";
import {
  binaryName,
  canonicalizeAbsolutePath,
  hasForkBomb,
  hasUnsafeLeadingEnv,
  isTrustedExecutablePath,
  resolvesToRoot,
  splitLeadingEnv,
  tokenizeShell,
  unwrapCommandWrappers,
} from "./shell-command-lexer.js";
import {
  CHECKED_READ_ONLY_COMMANDS,
  PS_EVERY_PROCESS,
  SAFE_READ_ONLY_COMMANDS,
} from "./shell-read-only-commands.js";

type ShellCommandTier = "safe" | "consequential" | "blocked";

type ShellCommandVerdict = {
  tier: ShellCommandTier;
  blockReason?: string;
  /** Normalized command keys extracted from each segment (e.g. `["git push"]`, `["rm"]`). */
  commandKeys: string[];
  /** Subset of `commandKeys` from segments that are not pure read-only fast-path commands. */
  consequentialCommandKeys: string[];
  /**
   * Whether every consequential segment can be saved as a narrow `matchKind: "command"` standing
   * rule. False for shell wrappers, interpreters, subshells, redirections, unsafe flags/env, or
   * sensitive reads.
   */
  allowsStandingCommandRule: boolean;
};

/** Valid normalized command rule value: 1 or 2 lowercase tokens (e.g. `rm`, `git push`, `pnpm test`). */
const COMMAND_RULE_PATTERN = /^[a-z0-9._-]+(?: [a-z0-9._-]+)?$/;

export function normalizeCommandRuleValue(raw: string): string | undefined {
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return COMMAND_RULE_PATTERN.test(normalized) ? normalized : undefined;
}

const FIND_MUTATING_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

const UNIQ_VALUE_FLAGS = new Set([
  "-f",
  "-s",
  "-w",
  "--skip-fields",
  "--skip-chars",
  "--check-chars",
]);

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "describe",
  "ls-files",
  "ls-tree",
  "cat-file",
  "blame",
  "shortlog",
  "grep",
  "rev-list",
  "merge-base",
]);

const GIT_CONFIG_READ_FLAGS = new Set([
  "--global",
  "--local",
  "--system",
  "--show-origin",
  "--show-scope",
  "--name-only",
  "--null",
  "-z",
]);

const GIT_BRANCH_VALUE_FLAGS = new Set([
  "--format",
  "--sort",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--color",
  "--abbrev",
  "--column",
]);

/** Commands that take a meaningful subcommand as their second token in rule keys. */
const SUBCOMMAND_BINARIES = new Set([
  "git",
  "gh",
  "pnpm",
  "npm",
  "yarn",
  "npx",
  "uv",
  "pip",
  "pip3",
  "cargo",
  "go",
  "docker",
  "kubectl",
  "brew",
  "apt",
  "apt-get",
  "systemctl",
  "service",
]);

/** Value-taking global flags skipped when extracting subcommands for `SUBCOMMAND_BINARIES`. */
const SUBCOMMAND_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  git: new Set(["-C", "-c", "--git-dir", "--work-tree", "--config-env", "--exec-path"]),
  gh: new Set(["-R", "--repo"]),
  pnpm: new Set(["-C", "--dir", "--filter", "-F"]),
  npm: new Set(["--prefix", "--workspace", "-w"]),
  yarn: new Set(["--cwd"]),
  docker: new Set(["-H", "--host", "--context", "--config"]),
  kubectl: new Set(["-n", "--namespace", "--context", "--kubeconfig"]),
};

/**
 * Interpreters, wrappers, and arbitrary-execution binaries that cannot be saved as standing
 * `Always allow` command rules.
 */
const NON_STANDING_COMMAND_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ash",
  "fish",
  "ksh",
  "busybox",
  "toybox",
  "csh",
  "tcsh",
  "cmd",
  "cmd.exe",
  "powershell",
  "pwsh",
  "python",
  "python3",
  "python2",
  "node",
  "nodejs",
  "deno",
  "bun",
  "bunx",
  "tsx",
  "ts-node",
  "npx",
  "pnpx",
  "uvx",
  "pipx",
  "ruby",
  "perl",
  "php",
  "lua",
  "awk",
  "gawk",
  "nawk",
  "mawk",
  "sed",
  "eval",
  "exec",
  "source",
  ".",
  "env",
  "xargs",
  "sudo",
  "su",
  "doas",
  "nohup",
  "timeout",
  "nice",
  "stdbuf",
  "script",
  "expect",
  "ssh",
  "find",
  "fd",
  "rg",
  "tar",
  "zip",
  "make",
  "just",
  "rake",
  "parallel",
  "watch",
  "time",
  "command",
  "setsid",
  "strace",
  "gdb",
  "lldb",
  "screen",
  "tmux",
  "crontab",
  "osascript",
  "socat",
  "nc",
]);

/** Specific `<binary> <subcommand>` pairs that run arbitrary code and cannot be standing-allowed. */
const NON_STANDING_SUBCOMMANDS = new Set([
  "docker run",
  "docker exec",
  "kubectl exec",
  "kubectl run",
  "npm run",
  "npm exec",
  "pnpm run",
  "pnpm exec",
  "pnpm dlx",
  "yarn run",
  "yarn dlx",
  "uv run",
  "cargo run",
  "go run",
]);

/** Bare subcommand binaries that are too broad without a subcommand for `Always allow`. */
const NON_STANDING_BARE_BINARIES = new Set([
  "git",
  "docker",
  "kubectl",
  "gh",
  "pnpm",
  "npm",
  "yarn",
]);

export function commandAllowsStandingApproval(commandKey: string): boolean {
  const normalized = normalizeCommandRuleValue(commandKey);
  if (!normalized) return false;
  if (NON_STANDING_SUBCOMMANDS.has(normalized)) return false;
  const parts = normalized.split(" ");
  const binary = parts[0]!;
  if (NON_STANDING_COMMAND_BINARIES.has(binary)) return false;
  if (parts.length === 1 && NON_STANDING_BARE_BINARIES.has(binary)) return false;
  return true;
}

/** Curated common consequential commands offered in the Settings rule picker. */
export const COMMON_SHELL_COMMAND_RULES = [
  "rm",
  "curl",
  "wget",
  "git push",
  "git commit",
  "git checkout",
  "git reset",
  "pnpm install",
  "pnpm test",
  "npm install",
  "npm test",
  "pytest",
  "chmod",
] as const;

/** Sensitive local credential/key paths whose reads should never take the ungated fast path. */
const PROTECTED_CREDENTIAL_PATH =
  /(?:^|[/~=])(?:\.ssh|\.aws|\.gnupg|\.kube|\.netrc|\.npmrc|\.pypirc|\.env(?:\.[^/\s]+)?|id_(?:rsa|ed25519|ecdsa|dsa)|\.config\/gh\/hosts\.yml|\.config\/gcloud|\.git-credentials|\.docker\/config\.json|[^/\s]*\.pem|shadow|keychain)(?:$|[/\s])|(?:^|\/)proc\/\S*environ/i;

function readsProtectedPath(args: readonly string[]): boolean {
  return args.some((arg) => PROTECTED_CREDENTIAL_PATH.test(arg));
}

const RAW_BLOCK_DEVICE_REDIR = />\s*\/dev\/(?:r?disk|sd|nvme|hd|vd|xvd|mmcblk)/i;
const INLINE_SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);

const CATASTROPHIC_RM_TARGETS = new Set([
  "/",
  "/*",
  "/.",
  "/..",
  "~",
  "~/",
  "~/*",
  "$HOME",
  "$HOME/*",
  "${HOME}",
  "${HOME}/*",
  ".",
  "..",
  "/etc",
  "/usr",
  "/var",
  "/bin",
  "/sbin",
  "/boot",
  "/System",
  "/Users",
  "/home",
]);

function detectBlockedSegment(tokens: string[], rawCommand: string, depth = 0): string | undefined {
  if (hasForkBomb(rawCommand)) {
    return "Fork bombs are blocked.";
  }
  if (RAW_BLOCK_DEVICE_REDIR.test(rawCommand)) {
    return "Writing directly to raw block devices is blocked.";
  }
  const cmd = unwrapCommandWrappers(tokens);
  if (cmd.length === 0) return undefined;
  const bin = binaryName(cmd[0]!);
  const args = cmd.slice(1);

  // Recursively check inner script of `sh -c "..."` / `bash -lc "..."` / `eval "..."`.
  if (depth < 2 && (INLINE_SHELL_WRAPPERS.has(bin) || bin === "eval")) {
    const inner =
      bin === "eval"
        ? args.join(" ")
        : (() => {
            const cIndex = args.findIndex((arg) => /^-[a-zA-Z]*c$/.test(arg));
            return cIndex >= 0 ? args[cIndex + 1] : undefined;
          })();
    if (inner) {
      const innerParsed = tokenizeShell(inner);
      for (const seg of innerParsed.segments) {
        const innerBlock = detectBlockedSegment(seg.tokens, inner, depth + 1);
        if (innerBlock) return innerBlock;
      }
    }
  }

  if (bin === "mkfs" || bin.startsWith("mkfs.")) {
    return "Formatting filesystems with mkfs is blocked.";
  }
  if (bin === "shutdown" || bin === "reboot" || bin === "halt" || bin === "poweroff") {
    return `System power command (${bin}) is blocked.`;
  }
  if (
    bin === "dd" &&
    args.some((arg) => /^of=\/dev\/(?:r?disk|sd|nvme|hd|vd|xvd|mmcblk)/i.test(arg))
  ) {
    return "Writing directly to raw block devices with dd is blocked.";
  }
  if (
    bin === "chmod" &&
    args.some((arg) => arg === "-R" || arg === "--recursive") &&
    args.some((arg) => arg === "777" || arg === "0777" || arg === "a+rwx") &&
    args.some(resolvesToRoot)
  ) {
    return "Making the root filesystem world-writable is blocked.";
  }
  if (bin === "find" && args.includes("-delete") && args.some(resolvesToRoot)) {
    return "Deleting from the root filesystem with find -delete is blocked.";
  }
  if (bin === "find" && depth < 2) {
    const findBlock = detectBlockedFindExec(args, rawCommand, depth);
    if (findBlock) return findBlock;
  }
  if (bin === "rm") {
    let recursive = false;
    let noPreserveRoot = false;
    const targets: string[] = [];
    let endOfFlags = false;
    for (const arg of args) {
      if (!endOfFlags && arg === "--") {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && arg.startsWith("--")) {
        if (arg === "--recursive") recursive = true;
        if (arg === "--no-preserve-root") noPreserveRoot = true;
        continue;
      }
      if (!endOfFlags && arg.startsWith("-") && arg.length > 1) {
        if (/[rR]/.test(arg)) recursive = true;
        continue;
      }
      targets.push(arg);
    }
    if (noPreserveRoot) {
      return "Removing the root filesystem with --no-preserve-root is blocked.";
    }
    if (
      recursive &&
      targets.some((target) => {
        if (resolvesToRoot(target)) return true;
        const canonical = canonicalizeAbsolutePath(target);
        if (canonical && CATASTROPHIC_RM_TARGETS.has(canonical)) return true;
        const cleaned = target.replace(/\/+$/, "") || "/";
        return CATASTROPHIC_RM_TARGETS.has(target) || CATASTROPHIC_RM_TARGETS.has(cleaned);
      })
    ) {
      return "Recursive deletion of /, ~, or system root directories is blocked.";
    }
  }
  return undefined;
}

function findExcludesStartDir(predicates: readonly string[]): boolean {
  for (let i = 0; i < predicates.length; i++) {
    const token = predicates[i]!.toLowerCase();
    const next = predicates[i + 1]?.toLowerCase();
    if (
      token === "-type" &&
      next &&
      (next === "f" || next === "l" || next === "p" || next === "s")
    ) {
      return true;
    }
    if (token === "-mindepth" && next && Number(next) >= 1) {
      return true;
    }
  }
  return false;
}

function detectBlockedFindExec(
  args: string[],
  rawCommand: string,
  depth: number,
): string | undefined {
  // Search roots are positional arguments before the first expression flag/predicate.
  const searchRoots: string[] = [];
  let exprStart = 0;
  for (; exprStart < args.length; exprStart++) {
    const arg = args[exprStart]!;
    if (arg === "(" || arg === "!" || arg.startsWith("-")) break;
    searchRoots.push(arg);
  }
  const effectiveRoot = searchRoots[0] ?? ".";
  const targetsRoot = searchRoots.some(resolvesToRoot);
  for (let i = exprStart; i < args.length; i++) {
    const flag = args[i]!.toLowerCase();
    if (flag !== "-exec" && flag !== "-execdir" && flag !== "-ok" && flag !== "-okdir") continue;
    const excludesStartDir = findExcludesStartDir(args.slice(exprStart, i));
    const innerTokens: string[] = [];
    let j = i + 1;
    while (j < args.length && args[j] !== ";" && args[j] !== "+") {
      // Substitute `{}` with the search root when the search targets `/` or can pass the starting
      // directory itself (`find /home -exec rm -rf {} +`), while keeping `-type f` / `-mindepth 1`
      // file cleanups (`find . -type f -name '*.tmp' -exec rm -rf {} +`) approval-gated.
      const resolved =
        args[j] === "{}"
          ? targetsRoot
            ? "/"
            : !excludesStartDir
              ? effectiveRoot
              : args[j]!
          : args[j]!;
      innerTokens.push(resolved);
      j++;
    }
    if (innerTokens.length > 0) {
      const innerBlock = detectBlockedSegment(innerTokens, rawCommand, depth + 1);
      if (innerBlock) return innerBlock;
      if (targetsRoot) {
        const innerBin = binaryName(unwrapCommandWrappers(innerTokens)[0] ?? "");
        if (innerBin === "rm" || innerBin === "chmod") {
          return `Running ${innerBin} over the root filesystem via find ${flag} is blocked.`;
        }
      }
    }
    i = j;
  }
  return undefined;
}

const GIT_EXEC_LONG_FLAGS = [
  "open-files-in-pager",
  "ext-diff",
  "textconv",
  "difftool",
  "tool",
  "exec",
  "upload-pack",
  "receive-pack",
];

/**
 * Git flags that start a program. `-O` takes its pager attached and can sit in a cluster of short
 * flags (`-nOsh`); long flags may be shortened (`--open-files-in-pag=sh`).
 */
function isGitExecFlag(arg: string): boolean {
  if (/^-[a-zA-Z0-9]*O/.test(arg)) return true;
  // `--text` is its own flag, not a short form of `--textconv`.
  return arg !== "--text" && isLongFlag(arg, GIT_EXEC_LONG_FLAGS);
}

function isSafeGitSegment(args: string[]): boolean {
  // Only allow `-C <dir>` as a global flag on the fast path; `-c`, `--config-env`, `--exec-path`,
  // `--git-dir`, and `--work-tree` can inject arbitrary commands or target external repos.
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    const flag = args[i]!;
    if (flag === "-C") {
      i += 2;
      continue;
    }
    return false;
  }
  const sub = args[i]?.toLowerCase();
  if (!sub) return false;
  const rest = args.slice(i + 1);
  if (rest.some((arg) => isLongFlag(arg, ["output"]) || isGitExecFlag(arg))) {
    return false;
  }
  if (GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return true;
  if (sub === "branch") {
    if (rest.length === 0) return true;
    let hasListFlag = false;
    let positionalCount = 0;
    for (let j = 0; j < rest.length; j++) {
      const arg = rest[j]!;
      if (arg === "--") {
        positionalCount += rest.length - j - 1;
        break;
      }
      if (
        /^-(?:[a-zA-Z]*[dDmMcCfFut])|^--(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description|create-reflog|track|no-track)(?:=|$)/.test(
          arg,
        )
      ) {
        return false;
      }
      if (arg === "--list") {
        hasListFlag = true;
        continue;
      }
      if (GIT_BRANCH_VALUE_FLAGS.has(arg)) {
        j++;
        continue;
      }
      if (arg.startsWith("-")) continue;
      positionalCount++;
    }
    return positionalCount === 0 || hasListFlag;
  }
  if (sub === "tag") {
    if (rest.length === 0) return true;
    if (
      rest.some((arg) =>
        /^-(?:[a-zA-Z]*[dfasumF])|^--(?:delete|force|annotate|sign|local-user|message|file|cleanup)(?:=|$)/.test(
          arg,
        ),
      )
    ) {
      return false;
    }
    return rest.includes("-l") || rest.includes("--list");
  }
  if (sub === "remote") {
    if (rest.length === 0) return true;
    if (rest.every((arg) => arg === "-v" || arg === "--verbose")) return true;
    if (rest[0] === "show") return rest.includes("-n");
    if (rest[0] === "get-url") return true;
    return false;
  }
  if (sub === "config") {
    // An allowlist: git accepts abbreviated long flags and `-e`, which opens an editor.
    return (
      rest.length > 0 &&
      (rest[0] === "--get" || rest[0] === "--list" || rest[0] === "-l") &&
      rest.slice(1).every((arg) => !arg.startsWith("-") || GIT_CONFIG_READ_FLAGS.has(arg))
    );
  }
  return false;
}

/**
 * Whether `arg` is one of `names` as a long flag. GNU option parsing accepts any unambiguous
 * prefix (`--compress-prog=sh`), so a prefix counts.
 */
function isLongFlag(arg: string, names: readonly string[]): boolean {
  if (!arg.startsWith("--")) return false;
  const name = arg.slice(2).split("=")[0]!;
  return name.length > 0 && names.some((candidate) => candidate.startsWith(name));
}

/** Whether a cluster of short flags (`-uo`) contains one of `letters`. */
function hasShortFlag(arg: string, letters: string): boolean {
  return /^-[^-]/.test(arg) && [...arg.slice(1)].some((letter) => letters.includes(letter));
}

function isSafeUniqArgs(args: string[]): boolean {
  let positional = 0;
  let endOfFlags = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && UNIQ_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (!endOfFlags && arg.startsWith("-") && arg.length > 1) continue;
    positional++;
    // Second positional argument is an output file that `uniq` overwrites.
    if (positional > 1) return false;
  }
  return true;
}

function isSafeSegment(segment: TokenizedSegment): boolean {
  if (segment.hasExpansion) return false;
  const { envNames, cmd } = splitLeadingEnv(segment.tokens);
  if (hasUnsafeLeadingEnv(envNames)) return false;
  if (cmd.length === 0) return true;
  if (!isTrustedExecutablePath(cmd[0]!)) return false;
  const bin = binaryName(cmd[0]!);
  const args = cmd.slice(1);
  if (readsProtectedPath(args)) return false;
  if (SAFE_READ_ONLY_COMMANDS.has(bin)) return true;
  if (bin === "uniq") return isSafeUniqArgs(args);
  if (bin === "tree") {
    return !args.some(
      (arg) =>
        arg === "-o" || arg.startsWith("-o") || arg === "--output" || arg.startsWith("--output="),
    );
  }
  if (bin === "date") {
    return (
      !args.some((arg) => /^-(?:[a-zA-Z]*[sf])|^--(?:set|file)(?:=|$)/.test(arg)) &&
      args.every((arg) => arg.startsWith("-") || arg.startsWith("+"))
    );
  }
  if (bin === "hostname") {
    return (
      !args.some((arg) => arg === "-F" || arg === "--file" || arg.startsWith("--file=")) &&
      args.every((arg) => arg.startsWith("-"))
    );
  }
  if (bin === "find") {
    return !args.some((arg) => FIND_MUTATING_FLAGS.has(arg.toLowerCase()));
  }
  if (bin === "fd") {
    return !args.some((arg) => /^(-[xX]|--exec(?:-batch)?(?:=|$))/.test(arg));
  }
  if (bin === "rg") {
    return !args.some((arg) => /^--(?:pre|hostname-bin)(?:=|$)/.test(arg));
  }
  if (bin === "ag") {
    return !args.some((arg) => isLongFlag(arg, ["pager"]));
  }
  if (bin === "sort") {
    return !args.some(
      (arg) => hasShortFlag(arg, "o") || isLongFlag(arg, ["output", "compress-program"]),
    );
  }
  if (bin === "file") {
    return !args.some((arg) => hasShortFlag(arg, "C") || isLongFlag(arg, ["compile"]));
  }
  if (bin === "ps") {
    // A BSD-style `e` (`ps eww`, and `ps -auxe` when ps falls back to BSD parsing) prints every
    // process's environment, so only the usual "every process" spellings keep an `e`.
    return !args.some(
      (arg) => !arg.startsWith("--") && /^-?[a-zA-Z]*e/.test(arg) && !PS_EVERY_PROCESS.has(arg),
    );
  }
  if (bin === "yq") {
    return !args.some(
      (arg) => hasShortFlag(arg, "is") || /^--(?:inplace|split-exp)(?:=|$)/.test(arg),
    );
  }
  if (bin === "jq") {
    return !args.some((arg) => /\benv\b|\$ENV\b/.test(arg));
  }
  if (bin === "printf") {
    for (const arg of args) {
      if (arg === "--" || !arg.startsWith("-") || arg === "-") break;
      // Bash `printf -v` writes shell variables (such as PATH) and evaluates array subscripts.
      if (hasShortFlag(arg, "v")) return false;
    }
    return true;
  }
  if (bin === "test" || bin === "[") {
    // Bash `test -v` and `test -R` evaluate array subscripts in arithmetic context.
    return !args.some((arg) => arg === "-v" || arg === "-R");
  }
  if (bin === "git") return isSafeGitSegment(args);
  return false;
}

/**
 * Flags that let a subcommand binary execute arbitrary programs or target a different
 * repo/daemon/cluster, disqualifying the call from standing `Always allow` command rules.
 */
function hasUnsafeStandingFlags(cmd: string[]): boolean {
  const bin = binaryName(cmd[0]!);
  const args = cmd.slice(1);
  if (bin === "git") {
    return args.some(
      (arg) =>
        /^(?:-c|--config-env|--exec-path|--git-dir|--work-tree)(?:=|$)/.test(arg) ||
        isGitExecFlag(arg),
    );
  }
  if (bin === "kubectl") {
    return args.some((arg) => arg === "--kubeconfig" || arg.startsWith("--kubeconfig="));
  }
  if (bin === "docker") {
    return args.some((arg) => /^(?:-H|--host|--config)(?:=|$)/.test(arg));
  }
  if (bin === "printf" || bin === "test" || bin === "[") {
    return true;
  }
  return false;
}

function extractCommandKey(cmd: string[]): string | undefined {
  if (cmd.length === 0) return undefined;
  const bin = binaryName(cmd[0]!);
  if (!SUBCOMMAND_BINARIES.has(bin)) {
    return normalizeCommandRuleValue(bin);
  }
  const valueFlags = SUBCOMMAND_VALUE_FLAGS[bin];
  let i = 1;
  while (i < cmd.length && cmd[i]!.startsWith("-")) {
    const flag = cmd[i]!;
    if (valueFlags?.has(flag)) {
      i += 2;
      continue;
    }
    i++;
  }
  const sub = cmd[i];
  if (sub && !sub.startsWith("-") && /^[a-zA-Z0-9._-]+$/.test(sub)) {
    return normalizeCommandRuleValue(`${bin} ${sub}`);
  }
  return normalizeCommandRuleValue(bin);
}

function detectBlockedInCommand(raw: string, depth = 0): string | undefined {
  const parsed = tokenizeShell(raw);
  for (const segment of parsed.segments) {
    const blockReason = detectBlockedSegment(segment.tokens, raw, depth);
    if (blockReason) return blockReason;
  }
  if (depth < 2) {
    for (const sub of parsed.substitutions) {
      const subBlock = detectBlockedInCommand(sub, depth + 1);
      if (subBlock) return subBlock;
    }
  }
  return undefined;
}

function collectNestedCommandKeys(
  tokens: string[],
  keys: Set<string>,
  consequentialKeys: Set<string>,
  depth = 0,
): void {
  if (depth >= 2) return;
  const unwrapped = unwrapCommandWrappers(tokens);
  if (unwrapped.length === 0) return;
  const unwrappedKey = extractCommandKey(unwrapped);
  if (unwrappedKey) {
    keys.add(unwrappedKey);
    consequentialKeys.add(unwrappedKey);
  }
  const bin = binaryName(unwrapped[0]!);
  const args = unwrapped.slice(1);
  if (bin === "find") {
    for (let i = 0; i < args.length; i++) {
      const flag = args[i]!.toLowerCase();
      if (flag !== "-exec" && flag !== "-execdir" && flag !== "-ok" && flag !== "-okdir") continue;
      const innerTokens: string[] = [];
      let j = i + 1;
      while (j < args.length && args[j] !== ";" && args[j] !== "+") {
        innerTokens.push(args[j]!);
        j++;
      }
      if (innerTokens.length > 0) {
        collectNestedCommandKeys(innerTokens, keys, consequentialKeys, depth + 1);
      }
      i = j;
    }
  }
  if (INLINE_SHELL_WRAPPERS.has(bin) || bin === "eval") {
    const inner =
      bin === "eval"
        ? args.join(" ")
        : (() => {
            const cIndex = args.findIndex((arg) => /^-[a-zA-Z]*c$/.test(arg));
            return cIndex >= 0 ? args[cIndex + 1] : undefined;
          })();
    if (inner) {
      const innerParsed = tokenizeShell(inner);
      for (const seg of innerParsed.segments) {
        collectNestedCommandKeys(seg.tokens, keys, consequentialKeys, depth + 1);
      }
    }
  }
}

export function classifyShellCommand(command: string): ShellCommandVerdict {
  const trimmed = command.trim();
  if (!trimmed) {
    return {
      tier: "safe",
      commandKeys: [],
      consequentialCommandKeys: [],
      allowsStandingCommandRule: false,
    };
  }
  const parsed = tokenizeShell(trimmed);
  const blockReason = detectBlockedInCommand(trimmed);
  if (blockReason) {
    return {
      tier: "blocked",
      blockReason,
      commandKeys: [],
      consequentialCommandKeys: [],
      allowsStandingCommandRule: false,
    };
  }
  if (parsed.segments.length === 0) {
    return {
      tier: "safe",
      commandKeys: [],
      consequentialCommandKeys: [],
      allowsStandingCommandRule: false,
    };
  }

  const keys = new Set<string>();
  const consequentialKeys = new Set<string>();
  let allKeysValid = !parsed.hasSubstitution && !parsed.hasUnclosedQuote && !parsed.hasAnsiQuote;
  let anyProtectedRead = false;
  for (const segment of parsed.segments) {
    const { envNames, cmd } = splitLeadingEnv(segment.tokens);
    if (hasUnsafeLeadingEnv(envNames)) {
      allKeysValid = false;
    }
    if (cmd.length === 0) continue;
    if (!isTrustedExecutablePath(cmd[0]!)) {
      allKeysValid = false;
    }
    if (readsProtectedPath(cmd.slice(1))) anyProtectedRead = true;
    const key = extractCommandKey(cmd);
    const safe = isSafeSegment(segment);
    if (!safe && hasUnsafeStandingFlags(cmd)) {
      allKeysValid = false;
    }
    // A read-only command pushed off the fast path by an unresolved expansion cannot be
    // standing-allowed (prevents saving `Always allow: cat` for `cat .en[v]`).
    const bin = binaryName(cmd[0]!);
    if (
      !safe &&
      segment.hasExpansion &&
      (SAFE_READ_ONLY_COMMANDS.has(bin) || CHECKED_READ_ONLY_COMMANDS.has(bin))
    ) {
      allKeysValid = false;
    }
    if (!key || (!safe && !commandAllowsStandingApproval(key))) {
      allKeysValid = false;
    }
    if (key) {
      keys.add(key);
      if (!safe) consequentialKeys.add(key);
    }
    // Include commands hidden behind transparent wrappers (`env rm`, `sudo rm`, `bash -c 'rm'`)
    // so Block / Always ask rules still match them (while keeping `allKeysValid` false).
    if (!safe) {
      const unwrapped = unwrapCommandWrappers(segment.tokens);
      if (unwrapped.length > 0 && unwrapped[0] !== cmd[0]) {
        collectNestedCommandKeys(segment.tokens, keys, consequentialKeys);
      } else if (
        INLINE_SHELL_WRAPPERS.has(binaryName(cmd[0]!)) ||
        binaryName(cmd[0]!) === "eval" ||
        binaryName(cmd[0]!) === "find"
      ) {
        collectNestedCommandKeys(cmd, keys, consequentialKeys);
      }
    }
  }
  for (const sub of parsed.substitutions) {
    const subParsed = tokenizeShell(sub);
    for (const seg of subParsed.segments) {
      collectNestedCommandKeys(seg.tokens, keys, consequentialKeys);
    }
  }

  const commandKeys = [...keys];
  const consequentialCommandKeys = [...consequentialKeys];
  if (
    !parsed.hasRedirection &&
    !parsed.hasSubstitution &&
    !parsed.hasBackground &&
    !parsed.hasUnclosedQuote &&
    !parsed.hasAnsiQuote &&
    !anyProtectedRead &&
    consequentialCommandKeys.length === 0 &&
    parsed.segments.every(isSafeSegment)
  ) {
    return {
      tier: "safe",
      commandKeys,
      consequentialCommandKeys: [],
      allowsStandingCommandRule: false,
    };
  }

  return {
    tier: "consequential",
    commandKeys,
    consequentialCommandKeys,
    allowsStandingCommandRule:
      allKeysValid &&
      !parsed.hasRedirection &&
      !anyProtectedRead &&
      consequentialCommandKeys.length > 0,
  };
}

export function shellCommandArg(args: Record<string, unknown>): string | undefined {
  const raw = args.command ?? args.cmd;
  if (raw === undefined || raw === null) return undefined;
  return String(raw);
}

export { browserRunRequiresApproval } from "./browser-script-safety.js";
