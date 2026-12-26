/**
 * Pure, deterministic classification for `shell` / `user_computer_shell` commands and
 * `browser_run` scripts.
 *
 * Design:
 * - Safe read-only inspection commands (with no redirections, subshell escapes, dangerous flags,
 *   or sensitive credential file reads) take the fast path (ungated, 0 LLM calls).
 * - Everything else (writes, deletes, network calls, scripts, package installs, unknown binaries,
 *   redirections, subshells, sensitive path reads) is consequential and routes through Ask / Auto
 *   Review / saved rules.
 * - Catastrophic commands (`rm -rf /`, `mkfs`, fork bombs, raw disk writes, `chmod -R 777 /`) are
 *   hard-blocked in every mode, including Never ask.
 * - Broad interpreters/wrappers (`bash`, `sh`, `python`, `node`, `eval`, `sudo`, `docker run`,
 *   `npm run`, etc.) cannot be saved as standing `Always allow` command rules.
 */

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
   * rule. False for shell wrappers, interpreters, subshells, redirections, or sensitive reads.
   */
  allowsStandingCommandRule: boolean;
};

/** Valid normalized command rule value: 1 or 2 lowercase tokens (e.g. `rm`, `git push`, `pnpm test`). */
const COMMAND_RULE_PATTERN = /^[a-z0-9._-]+(?: [a-z0-9._-]+)?$/;

export function normalizeCommandRuleValue(raw: string): string | undefined {
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return COMMAND_RULE_PATTERN.test(normalized) ? normalized : undefined;
}

/**
 * Pure read-only commands that neither modify state nor make network calls when run without
 * redirections, command substitutions, or sensitive credential path reads.
 */
const SAFE_READ_ONLY_COMMANDS = new Set([
  "ls",
  "ll",
  "la",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "egrep",
  "fgrep",
  "ag",
  "pwd",
  "stat",
  "file",
  "which",
  "whereis",
  "type",
  "uname",
  "hostname",
  "whoami",
  "id",
  "date",
  "cal",
  "df",
  "du",
  "free",
  "uptime",
  "ps",
  "pgrep",
  "tree",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "md5sum",
  "sha256sum",
  "shasum",
  "cksum",
  "cmp",
  "diff",
  "comm",
  "uniq",
  "cut",
  "tr",
  "fold",
  "fmt",
  "column",
  "nl",
  "tac",
  "rev",
  "true",
  "false",
  "test",
  "[",
  "echo",
  "printf",
]);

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
const NON_STANDING_BARE_BINARIES = new Set(["git", "docker", "kubectl", "gh", "pnpm", "npm", "yarn"]);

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
  /(?:^|[/~])(?:\.ssh|\.aws|\.gnupg|\.kube|\.netrc|\.npmrc|\.pypirc|\.env(?:\.[^/\s]+)?|id_(?:rsa|ed25519|ecdsa|dsa)|\.config\/gh\/hosts\.yml|shadow|keychain)(?:$|[/\s])/i;

function readsProtectedPath(args: readonly string[]): boolean {
  return args.some((arg) => PROTECTED_CREDENTIAL_PATH.test(arg));
}

type TokenizedShell = {
  segments: string[][];
  hasRedirection: boolean;
  hasSubstitution: boolean;
  hasBackground: boolean;
  hasUnclosedQuote: boolean;
  hasAnsiQuote: boolean;
};

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Quote-aware shell lexer that extracts command segments separated by `&&`, `||`, `;`, `|`, `&`,
 * `(`, `)`, `{`, `}`, or newlines, while flagging output redirections, ANSI-C quotes, and
 * command/process substitutions.
 */
function tokenizeShell(input: string): TokenizedShell {
  const segments: string[][] = [];
  let currentSegment: string[] = [];
  let currentToken = "";
  let inSingle = false;
  let inDouble = false;
  let inAnsiSingle = false;
  let hasRedirection = false;
  let hasSubstitution = false;
  let hasBackground = false;
  let hasAnsiQuote = false;

  const flushToken = () => {
    if (currentToken.length > 0) {
      currentSegment.push(currentToken);
      currentToken = "";
    }
  };
  const flushSegment = () => {
    flushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inAnsiSingle) {
      if (ch === "\\" && next !== undefined) {
        currentToken += next;
        i++;
        continue;
      }
      if (ch === "'") inAnsiSingle = false;
      else currentToken += ch;
      continue;
    }

    if (inSingle) {
      if (ch === "'") inSingle = false;
      else currentToken += ch;
      continue;
    }

    if (inDouble) {
      if (ch === "\\" && next !== undefined) {
        currentToken += next;
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) {
        hasSubstitution = true;
      }
      currentToken += ch;
      continue;
    }

    // Outside quotes
    if (ch === "\\" && next !== undefined) {
      if (next === "\n") {
        i++;
        continue;
      }
      currentToken += next;
      i++;
      continue;
    }
    if (ch === "$" && next === "'") {
      hasAnsiQuote = true;
      inAnsiSingle = true;
      i++;
      continue;
    }
    if (ch === "$" && next === '"') {
      hasAnsiQuote = true;
      inDouble = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "#" && currentToken.length === 0) {
      while (i < input.length && input[i] !== "\n") i++;
      flushSegment();
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(")) {
      hasSubstitution = true;
      currentToken += ch;
      continue;
    }
    if ((ch === "<" || ch === ">") && next === "(") {
      hasSubstitution = true;
      currentToken += ch;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      flushSegment();
      continue;
    }
    if (ch === ">") {
      hasRedirection = true;
      flushToken();
      if (next === ">" || next === "&" || next === "|") i++;
      continue;
    }
    if (ch === "<") {
      if (next === ">") {
        hasRedirection = true;
        flushToken();
        i++;
        continue;
      }
      if (next === "<") {
        flushToken();
        i++;
        if (input[i + 1] === "<" || input[i + 1] === "-") i++;
        continue;
      }
      flushToken();
      continue;
    }
    if (ch === "&" && next === ">") {
      hasRedirection = true;
      flushToken();
      i++;
      if (input[i + 1] === ">") i++;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      flushSegment();
      continue;
    }
    if (ch === "|") {
      flushSegment();
      if (next === "|" || next === "&") i++;
      continue;
    }
    if (ch === "&") {
      if (next === "&") {
        flushSegment();
        i++;
        continue;
      }
      hasBackground = true;
      flushSegment();
      continue;
    }
    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }
    // Strip fd prefix before `>` (e.g. `2>/dev/null` or `2>&1`), checking exact target boundary.
    if (/^\d+$/.test(currentToken + ch) && next === ">") {
      const fdTarget = input.slice(i + 2).trimStart();
      if (
        !/^\/dev\/null(?:[\s;|&)}]|$)/.test(fdTarget) &&
        !/^&[12](?:[\s;|&)}]|$)/.test(fdTarget)
      ) {
        hasRedirection = true;
      }
      currentToken = "";
      i++; // consume `>`
      if (input[i + 1] === ">" || input[i + 1] === "&") i++;
      continue;
    }
    currentToken += ch;
  }

  flushSegment();
  return {
    segments,
    hasRedirection,
    hasSubstitution,
    hasBackground,
    hasUnclosedQuote: inSingle || inDouble || inAnsiSingle,
    hasAnsiQuote,
  };
}

function binaryName(token: string): string {
  const slash = token.lastIndexOf("/");
  return (slash >= 0 ? token.slice(slash + 1) : token).toLowerCase();
}

function stripLeadingEnv(tokens: string[]): string[] {
  let index = 0;
  while (index < tokens.length && ENV_ASSIGNMENT.test(tokens[index]!)) index++;
  return tokens.slice(index);
}

const FORK_BOMB_PATTERN =
  /(?:^|[;\s])([A-Za-z_:][A-Za-z0-9_:]*)\s*\(\s*\)\s*\{[^}]*\1\s*\|\s*\1[^}]*&/;
const RAW_BLOCK_DEVICE_REDIR = />\s*\/dev\/(?:r?disk|sd|nvme|hd|vd|xvd|mmcblk)/i;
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
const INLINE_SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);

function detectBlockedSegment(tokens: string[], rawCommand: string, depth = 0): string | undefined {
  if (FORK_BOMB_PATTERN.test(rawCommand)) {
    return "Fork bombs are blocked.";
  }
  if (RAW_BLOCK_DEVICE_REDIR.test(rawCommand)) {
    return "Writing directly to raw block devices is blocked.";
  }
  const cmd = stripLeadingEnv(tokens);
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
        const innerBlock = detectBlockedSegment(seg, inner, depth + 1);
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
    args.some((arg) => arg === "/" || arg === "/*")
  ) {
    return "Making the root filesystem world-writable is blocked.";
  }
  if (bin === "find" && args.includes("-delete") && args.some((arg) => arg === "/" || arg === "/*")) {
    return "Deleting from the root filesystem with find -delete is blocked.";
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
        const cleaned = target.replace(/\/+$/, "") || "/";
        return CATASTROPHIC_RM_TARGETS.has(target) || CATASTROPHIC_RM_TARGETS.has(cleaned);
      })
    ) {
      return "Recursive deletion of /, ~, or system root directories is blocked.";
    }
  }
  return undefined;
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
  if (rest.some((arg) => arg === "--output" || arg.startsWith("--output="))) return false;
  if (GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return true;
  if (sub === "branch") {
    return !rest.some((arg) => /^-[dDmMfFcC]$|^--(delete|move|copy|force)$/.test(arg));
  }
  if (sub === "tag") {
    return !rest.some((arg) => /^-[dfasu]$|^--(delete|force|annotate|sign)$/.test(arg));
  }
  if (sub === "remote") {
    return rest.length === 0 || rest[0] === "-v" || rest[0] === "--verbose" || rest[0] === "show";
  }
  if (sub === "config") {
    return (
      rest.length > 0 &&
      (rest[0] === "--get" || rest[0] === "--list" || rest[0] === "-l") &&
      !rest.some((arg) => /^--(unset|replace-all|add|edit|rename-section|remove-section)/.test(arg))
    );
  }
  return false;
}

function isSafeSegment(tokens: string[]): boolean {
  const cmd = stripLeadingEnv(tokens);
  if (cmd.length === 0) return true;
  const bin = binaryName(cmd[0]!);
  const args = cmd.slice(1);
  if (readsProtectedPath(args)) return false;
  if (SAFE_READ_ONLY_COMMANDS.has(bin)) return true;
  if (bin === "find") {
    return !args.some((arg) => FIND_MUTATING_FLAGS.has(arg.toLowerCase()));
  }
  if (bin === "fd") {
    return !args.some((arg) => /^(-[xX]|--exec(?:-batch)?(?:=|$))/.test(arg));
  }
  if (bin === "rg") {
    return !args.some((arg) => arg === "--pre" || arg.startsWith("--pre="));
  }
  if (bin === "sort") {
    return !args.some((arg) => arg === "-o" || arg.startsWith("-o") || arg === "--output" || arg.startsWith("--output="));
  }
  if (bin === "yq") {
    return !args.some((arg) => arg === "-i" || arg === "--inplace");
  }
  if (bin === "jq") {
    return !args.some((arg) => /\benv\b|\$ENV\b/.test(arg));
  }
  if (bin === "git") return isSafeGitSegment(args);
  return false;
}

function extractCommandKey(tokens: string[]): string | undefined {
  const cmd = stripLeadingEnv(tokens);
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
  for (const segment of parsed.segments) {
    const blockReason = detectBlockedSegment(segment, trimmed);
    if (blockReason) {
      return {
        tier: "blocked",
        blockReason,
        commandKeys: [],
        consequentialCommandKeys: [],
        allowsStandingCommandRule: false,
      };
    }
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
    const cmd = stripLeadingEnv(segment);
    if (cmd.length === 0) continue;
    if (readsProtectedPath(cmd.slice(1))) anyProtectedRead = true;
    const key = extractCommandKey(cmd);
    const safe = isSafeSegment(cmd);
    if (!key || (!safe && !commandAllowsStandingApproval(key))) {
      allKeysValid = false;
    }
    if (key) {
      keys.add(key);
      if (!safe) consequentialKeys.add(key);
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

/**
 * Pure Python AST-lite check for `browser_run` scripts.
 * Normalizes NFKC to defeat fullwidth Unicode identifier tricks, rejects any `import` other than
 * standalone `json`/`re`/`math`/`time`, rejects dunders and Python OS/file/escape primitives.
 */
const SAFE_BROWSER_IMPORT_LINE = /^\s*import\s+(?:json|re|math|time)\s*(?:#.*)?$/;
const ANY_IMPORT_LINE = /^\s*(?:import|from)\b/;
const BROWSER_RUN_ESCAPE_PATTERN =
  /\b(?:open|exec|eval|compile|getattr|setattr|delattr|globals|locals|vars|breakpoint|input|__[a-zA-Z0-9_]+__|f_builtins|f_globals)\b|\._p\b/;

export function browserRunRequiresApproval(code: string): boolean {
  const normalized = code.normalize("NFKC");
  if (BROWSER_RUN_ESCAPE_PATTERN.test(normalized)) return true;
  for (const line of normalized.split(/\r?\n/)) {
    if (ANY_IMPORT_LINE.test(line) && !SAFE_BROWSER_IMPORT_LINE.test(line)) return true;
  }
  return false;
}
