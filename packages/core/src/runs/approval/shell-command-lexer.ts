/**
 * AST-backed shell parsing (`unbash`), path canonicalization, wrapper unwrapping, and fork-bomb
 * detection used by `shell-command-safety.ts`.
 */

import type {
  ArithmeticExpression,
  Assignment,
  CommandNode,
  CompoundList,
  DoubleQuotedChild,
  ParameterOperation,
  ParsedScript,
  PipelineNode,
  Redirection,
  Statement,
  TestExpression,
  Word,
  WordPart,
} from "unbash";
import { parse } from "unbash";

export type TokenizedSegment = {
  tokens: string[];
  hasExpansion: boolean;
};

type TokenizedShell = {
  segments: TokenizedSegment[];
  /** Inner command strings found inside `$(...)`, backticks, or process substitutions. */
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

function isBenignRedirect(redir: Redirection, targetHasExpansion: boolean): boolean {
  if (targetHasExpansion || redir.type !== "Redirect") return false;
  if (redir.descriptor?.type !== "FileDescriptor") return false;
  const target = redir.target?.value;
  if ((redir.operator === ">" || redir.operator === ">>") && target === "/dev/null") {
    return true;
  }
  return redir.operator === ">&" && (target === "1" || target === "2");
}

/**
 * Parse a shell string with `unbash`'s POSIX/Bash AST parser, extracting simple command segments
 * while failing closed on parse errors, redirections (except `2>/dev/null` / `2>&1`), compound
 * control structures, ANSI-C / locale quotes, expansions, and command/process substitutions.
 */
export function tokenizeShell(input: string): TokenizedShell {
  const ast = parse(input);
  const segments: TokenizedSegment[] = [];
  const substitutions: string[] = [];
  let hasRedirection = false;
  let hasSubstitution = false;
  let hasBackground = false;
  let hasUnclosedQuote = Boolean(ast.errors?.length);
  let hasAnsiQuote = false;

  const recordSubstitutionScript = (script: ParsedScript | undefined, source: string) => {
    hasSubstitution = true;
    if (!script) return;
    if (script.errors?.length) hasUnclosedQuote = true;
    const subSource = script.source ?? source.slice(script.pos, script.end);
    const trimmed = subSource.trim();
    if (trimmed) substitutions.push(trimmed);
  };

  const inspectArithmetic = (expr: ArithmeticExpression | undefined, source: string): boolean => {
    if (!expr) return false;
    switch (expr.type) {
      case "ArithmeticBinary": {
        const left = inspectArithmetic(expr.left, source);
        const right = inspectArithmetic(expr.right, source);
        return left || right;
      }
      case "ArithmeticUnary":
        return inspectArithmetic(expr.operand, source);
      case "ArithmeticTernary": {
        const test = inspectArithmetic(expr.test, source);
        const consequent = inspectArithmetic(expr.consequent, source);
        const alternate = inspectArithmetic(expr.alternate, source);
        return test || consequent || alternate;
      }
      case "ArithmeticGroup":
        return inspectArithmetic(expr.expression, source);
      case "ArithmeticWord":
        return inspectWordParts(expr.parts, source);
      case "ArithmeticCommandExpansion":
        recordSubstitutionScript(expr.script, source);
        return true;
    }
  };

  const inspectParamOp = (op: ParameterOperation | undefined, source: string): void => {
    if (!op) return;
    switch (op.type) {
      case "Default":
      case "Remove":
      case "Transform":
        inspectWord(op.operand, source);
        break;
      case "Replace":
        inspectWord(op.pattern, source);
        inspectWord(op.replacement, source);
        break;
      case "Slice":
        inspectWord(op.offset, source);
        if (op.length) inspectWord(op.length, source);
        break;
      case "CaseModification":
        if (op.operand) inspectWord(op.operand, source);
        break;
      case "Names":
      case "Unknown":
        break;
    }
  };

  const inspectDoubleQuoted = (parts: readonly DoubleQuotedChild[], source: string): boolean => {
    let expanded = false;
    for (const part of parts) {
      switch (part.type) {
        case "Literal":
          break;
        case "SimpleExpansion":
          expanded = true;
          break;
        case "ParameterExpansion":
          expanded = true;
          if (part.index) inspectWord(part.index, source);
          inspectParamOp(part.operation, source);
          break;
        case "CommandExpansion":
          expanded = true;
          recordSubstitutionScript(part.script, source);
          break;
        case "ArithmeticExpansion":
          expanded = true;
          inspectArithmetic(part.expression, source);
          break;
      }
    }
    return expanded;
  };

  const inspectWordParts = (parts: readonly WordPart[] | undefined, source: string): boolean => {
    if (!parts) return false;
    let expanded = false;
    for (const part of parts) {
      switch (part.type) {
        case "Literal":
        case "SingleQuoted":
          break;
        case "DoubleQuoted":
          if (inspectDoubleQuoted(part.parts, source)) expanded = true;
          break;
        case "AnsiCQuoted":
          hasAnsiQuote = true;
          break;
        case "LocaleString":
          hasAnsiQuote = true;
          if (inspectDoubleQuoted(part.parts, source)) expanded = true;
          break;
        case "SimpleExpansion":
          expanded = true;
          break;
        case "ParameterExpansion":
          expanded = true;
          if (part.index) inspectWord(part.index, source);
          inspectParamOp(part.operation, source);
          break;
        case "CommandExpansion":
        case "ProcessSubstitution":
          expanded = true;
          recordSubstitutionScript(part.script, source);
          break;
        case "ArithmeticExpansion":
          expanded = true;
          inspectArithmetic(part.expression, source);
          break;
        case "Glob":
          expanded = true;
          if (part.kind === "bracket") inspectWordParts(part.parts, source);
          break;
        case "ExtendedGlob":
        case "BraceExpansion":
          expanded = true;
          inspectWordParts(part.parts, source);
          break;
      }
    }
    return expanded;
  };

  const inspectWord = (word: Word, source: string): boolean => inspectWordParts(word.parts, source);

  const inspectAssignment = (assignment: Assignment, source: string): boolean => {
    let expanded = false;
    if (assignment.index && inspectWord(assignment.index, source)) expanded = true;
    if (assignment.value.type === "Word") {
      if (inspectWord(assignment.value, source)) expanded = true;
    } else {
      expanded = true;
      for (const el of assignment.value.elements) {
        inspectWord(el, source);
      }
    }
    return expanded;
  };

  const inspectRedirect = (redir: Redirection, source: string): void => {
    if (redir.type === "HereDoc") {
      hasRedirection = true;
      inspectWordParts(redir.body.parts, source);
      return;
    }
    const targetExpanded = redir.target ? inspectWord(redir.target, source) : false;
    if (!isBenignRedirect(redir, targetExpanded)) {
      hasRedirection = true;
    }
  };

  const inspectTest = (expr: TestExpression, source: string): void => {
    switch (expr.type) {
      case "TestUnary":
        inspectWord(expr.operand, source);
        break;
      case "TestBinary":
        inspectWord(expr.left, source);
        inspectWord(expr.right, source);
        break;
      case "TestLogical":
        for (const op of expr.operands) inspectTest(op, source);
        break;
      case "TestNot":
        inspectTest(expr.operand, source);
        break;
      case "TestGroup":
        inspectTest(expr.expression, source);
        break;
    }
  };

  const walkCompoundList = (list: CompoundList, source: string): void => {
    for (const stmt of list.commands) walkStatement(stmt, source);
  };

  const walkCommandNode = (node: CommandNode, source: string): void => {
    switch (node.type) {
      case "Command": {
        const tokens: string[] = [];
        let segmentHasExpansion = false;
        for (const item of node.prefix) {
          if (item.type === "Assignment") {
            if (inspectAssignment(item, source)) segmentHasExpansion = true;
            const value = item.value.type === "Word" ? item.value.value : item.text;
            tokens.push(`${item.name}${item.append ? "+=" : "="}${value}`);
          } else {
            inspectRedirect(item, source);
          }
        }
        if (node.name) {
          if (inspectWord(node.name, source)) segmentHasExpansion = true;
          tokens.push(node.name.value);
        }
        for (const item of node.suffix) {
          if (item.type === "Word") {
            if (inspectWord(item, source)) segmentHasExpansion = true;
            tokens.push(item.value);
          } else if (item.type === "Assignment") {
            if (inspectAssignment(item, source)) segmentHasExpansion = true;
            const value = item.value.type === "Word" ? item.value.value : item.text;
            tokens.push(`${item.name}${item.append ? "+=" : "="}${value}`);
          } else {
            inspectRedirect(item, source);
          }
        }
        if (tokens.length > 0) {
          segments.push({ tokens, hasExpansion: segmentHasExpansion });
        }
        return;
      }
      case "Redirected":
        for (const redir of node.redirects) inspectRedirect(redir, source);
        walkCommandNode(node.command, source);
        return;
      case "Subshell":
      case "BraceGroup":
        // Compound grouping fails closed on fast-path & standing rules, while still inspecting
        // inner commands for hard blocks.
        hasSubstitution = true;
        walkCompoundList(node.body, source);
        return;
      case "If":
        hasSubstitution = true;
        walkCompoundList(node.clause, source);
        walkCompoundList(node.then, source);
        for (const elif of node.elif) {
          walkCompoundList(elif.clause, source);
          walkCompoundList(elif.then, source);
        }
        if (node.else) walkCompoundList(node.else, source);
        return;
      case "For":
      case "Select":
        hasSubstitution = true;
        if (node.wordlist) {
          for (const word of node.wordlist) inspectWord(word, source);
        }
        walkCompoundList(node.body, source);
        return;
      case "ArithmeticFor":
        hasSubstitution = true;
        inspectArithmetic(node.initialize, source);
        inspectArithmetic(node.test, source);
        inspectArithmetic(node.update, source);
        walkCompoundList(node.body, source);
        return;
      case "While":
        hasSubstitution = true;
        walkCompoundList(node.clause, source);
        walkCompoundList(node.body, source);
        return;
      case "Case":
        hasSubstitution = true;
        inspectWord(node.word, source);
        for (const item of node.items) {
          for (const pat of item.pattern) inspectWord(pat, source);
          walkCompoundList(item.body, source);
        }
        return;
      case "Function":
        hasSubstitution = true;
        if (node.body.type === "CompoundList") walkCompoundList(node.body, source);
        else walkCommandNode(node.body, source);
        return;
      case "Coproc":
        hasBackground = true;
        if (node.body.type === "CompoundList") walkCompoundList(node.body, source);
        else walkCommandNode(node.body, source);
        return;
      case "TestCommand":
        hasSubstitution = true;
        inspectTest(node.expression, source);
        return;
      case "ArithmeticCommand":
        hasSubstitution = true;
        inspectArithmetic(node.expression, source);
        return;
    }
  };

  const walkPipelineNode = (node: PipelineNode, source: string): void => {
    if (node.type === "Pipeline") {
      for (const cmd of node.commands) walkCommandNode(cmd, source);
      return;
    }
    walkCommandNode(node, source);
  };

  const walkStatement = (stmt: Statement, source: string): void => {
    if (stmt.background) hasBackground = true;
    if (stmt.command.type === "AndOr") {
      for (const cmd of stmt.command.commands) walkPipelineNode(cmd, source);
      return;
    }
    walkPipelineNode(stmt.command, source);
  };

  const scriptSource = ast.source ?? input;
  for (const stmt of ast.commands) walkStatement(stmt, scriptSource);

  return {
    segments,
    substitutions,
    hasRedirection,
    hasSubstitution,
    hasBackground,
    hasUnclosedQuote,
    hasAnsiQuote,
  };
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
