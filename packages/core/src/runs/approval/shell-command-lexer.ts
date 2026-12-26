/**
 * Quote-aware shell tokenization, path canonicalization, wrapper unwrapping, and fork-bomb
 * detection used by `shell-command-safety.ts`.
 */

export type TokenizedSegment = {
  tokens: string[];
  hasExpansion: boolean;
};

type TokenizedShell = {
  segments: TokenizedSegment[];
  /** Inner command strings found inside `$(...)` or backticks (including inside double quotes). */
  substitutions: string[];
  hasRedirection: boolean;
  hasSubstitution: boolean;
  hasBackground: boolean;
  hasUnclosedQuote: boolean;
  hasAnsiQuote: boolean;
};

/** Locale/display env vars that cannot redirect executable lookup or inject code. */
const SAFE_ENV_VAR_NAME =
  /^(?:LANG|LC_[A-Z0-9_]+|TZ|NO_COLOR|FORCE_COLOR|CLICOLOR|CLICOLOR_FORCE|TERM|COLUMNS|LINES)$/;

const TRUSTED_BIN_PREFIXES = ["/bin/", "/usr/bin/", "/usr/local/bin/", "/opt/homebrew/bin/"];
const ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;

export function isTrustedExecutablePath(token: string): boolean {
  if (!token.includes("/")) return true;
  if (token.includes("..")) return false;
  return TRUSTED_BIN_PREFIXES.some(
    (prefix) => token.startsWith(prefix) && !token.slice(prefix.length).includes("/"),
  );
}

export function binaryName(token: string): string {
  const slash = token.lastIndexOf("/");
  return (slash >= 0 ? token.slice(slash + 1) : token).toLowerCase();
}

export function splitLeadingEnv(tokens: string[]): { envNames: string[]; cmd: string[] } {
  const envNames: string[] = [];
  let index = 0;
  while (index < tokens.length) {
    const match = ENV_ASSIGNMENT.exec(tokens[index]!);
    if (!match) break;
    envNames.push(match[1]!);
    index++;
  }
  return { envNames, cmd: tokens.slice(index) };
}

export function hasUnsafeLeadingEnv(envNames: readonly string[]): boolean {
  return envNames.some((name) => !SAFE_ENV_VAR_NAME.test(name));
}

/**
 * Quote-aware shell lexer that extracts command segments separated by `&&`, `||`, `;`, `|`, `&`,
 * `(`, `)`, `{`, `}`, or newlines, while flagging output redirections, ANSI-C quotes, unresolved
 * glob/brace/variable expansions, and command/process substitutions.
 */
export function tokenizeShell(input: string): TokenizedShell {
  const segments: TokenizedSegment[] = [];
  let currentSegment: string[] = [];
  let segmentHasExpansion = false;
  let currentToken = "";
  // Bash starts a word at a quote even when the quotes are empty, so `''#` is not a comment.
  let wordStarted = false;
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
    wordStarted = false;
  };
  const flushSegment = () => {
    flushToken();
    if (currentSegment.length > 0) {
      segments.push({ tokens: currentSegment, hasExpansion: segmentHasExpansion });
      currentSegment = [];
      segmentHasExpansion = false;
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
      } else if (ch === "$" && next !== undefined && /[A-Za-z_0-9{@*#?$!-]/.test(next)) {
        segmentHasExpansion = true;
      }
      currentToken += ch;
      continue;
    }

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
      wordStarted = true;
      i++;
      continue;
    }
    if (ch === "$" && next === '"') {
      hasAnsiQuote = true;
      inDouble = true;
      wordStarted = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      wordStarted = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      wordStarted = true;
      continue;
    }
    if (ch === "#" && currentToken.length === 0 && !wordStarted) {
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
    if (ch === "(" || ch === ")") {
      flushSegment();
      continue;
    }
    if (ch === "{" || ch === "}") {
      if (
        currentToken.length > 0 ||
        (ch === "{" && next !== undefined && !/\s/.test(next) && next !== ";")
      ) {
        segmentHasExpansion = true;
        currentToken += ch;
        continue;
      }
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
      i++;
      if (input[i + 1] === ">" || input[i + 1] === "&") i++;
      continue;
    }
    if (
      ch === "*" ||
      ch === "?" ||
      (ch === "[" && (currentToken.length > 0 || (next !== undefined && !/\s/.test(next))))
    ) {
      segmentHasExpansion = true;
    } else if (ch === "$" && next !== undefined && /[A-Za-z_0-9{@*#?$!-]/.test(next)) {
      segmentHasExpansion = true;
    }
    currentToken += ch;
  }

  flushSegment();
  return {
    segments,
    substitutions: extractSubstitutions(input),
    hasRedirection,
    hasSubstitution,
    hasBackground,
    hasUnclosedQuote: inSingle || inDouble || inAnsiSingle,
    hasAnsiQuote,
  };
}

/**
 * Extract inner command strings from `$(...)` and backticks (outside single quotes, including
 * inside double quotes) so hard blocks and Block/Ask command rules inspect substituted commands.
 */
function extractSubstitutions(input: string): string[] {
  const results: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let atWordStart = true;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      atWordStart = false;
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      atWordStart = false;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      atWordStart = false;
      continue;
    }
    if (!inDouble && ch === "#" && atWordStart) {
      while (i < input.length && input[i] !== "\n") i++;
      atWordStart = true;
      continue;
    }
    if (!inDouble && /[\s;|&(\n)]/.test(ch)) {
      atWordStart = true;
      continue;
    }
    if (ch === "$" && next === "(") {
      atWordStart = false;
      let depth = 1;
      let j = i + 2;
      let subSingle = false;
      let subDouble = false;
      while (j < input.length && depth > 0) {
        const c = input[j]!;
        if (subSingle) {
          if (c === "'") subSingle = false;
        } else if (c === "\\" && j + 1 < input.length) {
          j++;
        } else if (c === "'" && !subDouble) {
          subSingle = true;
        } else if (c === '"') {
          subDouble = !subDouble;
        } else if (!subDouble && c === "(") {
          depth++;
        } else if (!subDouble && c === ")") {
          depth--;
          if (depth === 0) break;
        }
        j++;
      }
      const inner = input.slice(i + 2, j).trim();
      if (inner) results.push(inner);
      i = j;
      continue;
    }
    if (ch === "`") {
      atWordStart = false;
      let j = i + 1;
      let inner = "";
      while (j < input.length && input[j] !== "`") {
        if (input[j] === "\\" && j + 1 < input.length) {
          inner += input[j + 1];
          j += 2;
          continue;
        }
        inner += input[j];
        j++;
      }
      if (inner.trim()) results.push(inner.trim());
      i = j;
      continue;
    }
    atWordStart = false;
  }
  return results;
}

/** Linear-time fork-bomb detector (avoids polynomial regex backtracking). */
export function hasForkBomb(raw: string): boolean {
  let cursor = 0;
  while (cursor < raw.length) {
    const openParen = raw.indexOf("(", cursor);
    if (openParen < 0) return false;
    cursor = openParen + 1;
    let i = openParen + 1;
    while (i < raw.length && /\s/.test(raw[i]!)) i++;
    if (raw[i] !== ")") continue;
    i++;
    while (i < raw.length && /\s/.test(raw[i]!)) i++;
    if (raw[i] !== "{") continue;
    const closeBrace = raw.indexOf("}", i + 1);
    if (closeBrace < 0) continue;

    let nameEnd = openParen;
    while (nameEnd > 0 && /\s/.test(raw[nameEnd - 1]!)) nameEnd--;
    let nameStart = nameEnd;
    while (nameStart > 0 && /[A-Za-z0-9_:]/.test(raw[nameStart - 1]!)) nameStart--;
    const fnName = raw.slice(nameStart, nameEnd);
    if (!fnName) continue;
    if (nameStart > 0 && !/[;\s\n]/.test(raw[nameStart - 1]!)) continue;

    const body = raw.slice(i + 1, closeBrace);
    if (!body.includes("&")) continue;
    const pipeIndex = body.indexOf("|");
    if (pipeIndex < 0) continue;
    const beforePipe = body.slice(0, pipeIndex).trim();
    const afterPipe = body.slice(pipeIndex + 1).trim();
    if (
      (beforePipe === fnName ||
        beforePipe.endsWith(` ${fnName}`) ||
        beforePipe.endsWith(`;${fnName}`)) &&
      (afterPipe === fnName ||
        afterPipe.startsWith(`${fnName} `) ||
        afterPipe.startsWith(`${fnName}&`) ||
        afterPipe.startsWith(`${fnName};`))
    ) {
      return true;
    }
  }
  return false;
}

export function canonicalizeAbsolutePath(target: string): string | undefined {
  if (!target.startsWith("/")) return undefined;
  const parts: string[] = [];
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

export function resolvesToRoot(target: string): boolean {
  const canonical = canonicalizeAbsolutePath(target);
  if (canonical === "/") return true;
  if (target.startsWith("/") && target.endsWith("/*")) {
    return canonicalizeAbsolutePath(target.slice(0, -1)) === "/";
  }
  return false;
}

const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-P"]),
  sudo: new Set(["-u", "-g", "-h", "-p", "-r", "-t", "-C", "-D", "-R", "-T"]),
  doas: new Set(["-u", "-C"]),
  exec: new Set(["-a"]),
  nice: new Set(["-n", "--adjustment"]),
  timeout: new Set(["-k", "-s", "--kill-after", "--signal"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
};

const TRANSPARENT_WRAPPERS = new Set([
  "env",
  "sudo",
  "doas",
  "command",
  "builtin",
  "exec",
  "nohup",
  "nice",
  "time",
  "timeout",
  "stdbuf",
  "setsid",
]);

/** Unwrap transparent command launchers (`env`, `sudo`, `command`, `timeout`, `nice`, etc.). */
export function unwrapCommandWrappers(tokens: string[]): string[] {
  let cmd = splitLeadingEnv(tokens).cmd;
  for (let hops = 0; hops < 8 && cmd.length > 0; hops++) {
    const bin = binaryName(cmd[0]!);
    if (!TRANSPARENT_WRAPPERS.has(bin)) break;
    const args = cmd.slice(1);
    const valueFlags = WRAPPER_VALUE_FLAGS[bin];
    const acceptsEnvArgs = bin === "env" || bin === "sudo" || bin === "doas";
    let i = 0;
    let expandedSplit = false;
    while (i < args.length) {
      const arg = args[i]!;
      if (arg === "--") {
        i++;
        break;
      }
      if (bin === "env" && (arg === "-S" || arg === "--split-string")) {
        const splitArg = args[i + 1];
        if (splitArg !== undefined) {
          const expanded = tokenizeShell(splitArg).segments[0]?.tokens ?? [];
          cmd = [...expanded, ...args.slice(i + 2)];
          expandedSplit = true;
          break;
        }
        i += 2;
        continue;
      }
      if (valueFlags?.has(arg)) {
        i += 2;
        continue;
      }
      if (arg.startsWith("-") && arg.length > 1) {
        i++;
        continue;
      }
      if (acceptsEnvArgs && ENV_ASSIGNMENT.test(arg)) {
        i++;
        continue;
      }
      break;
    }
    if (expandedSplit) continue;
    // `timeout` consumes a duration positional argument before the wrapped command.
    const nextStart = bin === "timeout" ? i + 1 : i;
    cmd = splitLeadingEnv(args.slice(nextStart)).cmd;
  }
  return cmd;
}
