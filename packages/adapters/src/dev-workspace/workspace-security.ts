import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AuthorizedRepository, ProjectCheckCommand } from "@rakazo/contracts";
import { ClientError, redactSecrets } from "@rakazo/core";

const execFileAsync = promisify(execFile);

export const BUILTIN_PATCH_WHITESPACE_CHECK_NAME = "patch-whitespace";

export const BUILTIN_PATCH_WHITESPACE_CHECK: ProjectCheckCommand = {
  name: BUILTIN_PATCH_WHITESPACE_CHECK_NAME,
  command: "builtin",
  args: [BUILTIN_PATCH_WHITESPACE_CHECK_NAME],
};

const ALLOWED_CHECK_BINARIES: ReadonlySet<string> = new Set([
  "pnpm",
  "npm",
  "npx",
  "node",
  "vitest",
  "tsc",
  "biome",
  "cargo",
  "go",
  "pytest",
  "python3",
  "git",
]);

const FORBIDDEN_CHECK_BINARIES: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "cmd",
  "powershell",
  "pwsh",
  "curl",
  "wget",
  "ssh",
  "scp",
  "rsync",
  "sudo",
  "su",
  "env",
  "eval",
]);

const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
]);

const SECRET_FILE_BASENAMES: ReadonlySet<string> = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
]);

const SECRET_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(rsa|ed25519|ecdsa)(\..+)?$/i,
];

const CREDENTIAL_TEXT_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(sk-[A-Za-z0-9_-]{20,})\b/,
  /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\b(AKIA[0-9A-Z]{16})\b/,
  /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/,
  /\b(Bearer\s+[A-Za-z0-9._-]{24,})\b/,
];

const SAFE_GIT_CONFIG_ARGS: readonly string[] = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.pager=cat",
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.external=",
  "-c",
  "status.submoduleSummary=false",
  "-c",
  "submodule.recurse=false",
  "-c",
  "protocol.ext.allow=never",
];

const SHELL_METACHAR_PATTERN = /[;&|$`()><\r\n"'\\*?[\]{}~]/;
const MAX_REGULAR_BLOB_BYTES = 1024 * 1024;

export function safeGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: os.tmpdir(),
    XDG_CONFIG_HOME: "/dev/null",
    LANG: "C.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_PAGER: "cat",
    GIT_ASKPASS: "true",
    GIT_LFS_SKIP_SMUDGE: "1",
    ...(extra ?? {}),
  };
}

export function safeGitArgs(
  repoOrWorktreePath: string,
  args: readonly string[],
  options: { literalPathspecs?: boolean } = {},
): string[] {
  return [
    ...(options.literalPathspecs ? ["--literal-pathspecs"] : []),
    ...SAFE_GIT_CONFIG_ARGS,
    "-C",
    repoOrWorktreePath,
    ...args,
  ];
}

export function parseWorkspaceRootsFromEnv(rawValue: string | undefined): string[] {
  if (!rawValue?.trim()) return [];
  const entries = rawValue
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const absolute = path.resolve(entry);
    if (!existsSync(absolute)) continue;
    const canonical = realpathSync(absolute);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    resolved.push(canonical);
  }
  return resolved;
}

export function isSensitiveRelativePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((segment) => segment === ".git")) return true;
  const baseName = segments.at(-1) ?? "";
  if (SECRET_FILE_BASENAMES.has(baseName)) return true;
  if (SECRET_FILE_PATTERNS.some((pattern) => pattern.test(baseName))) {
    if (/^\.env\.(example|sample|template)$/i.test(baseName)) return false;
    return true;
  }
  return false;
}

export function normalizeRepoRelativePath(rawPath: string): string {
  if (!rawPath || rawPath.includes("\0")) {
    throw new ClientError("BAD_REQUEST", "Path must be a valid repository-relative path.");
  }
  const unixPath = rawPath.replace(/\\/g, "/").trim();
  if (unixPath.startsWith("/") || /^[A-Za-z]:\//.test(unixPath)) {
    throw new ClientError("FORBIDDEN", "Absolute paths are not allowed inside a task workspace.");
  }
  const normalized = path.posix.normalize(unixPath).replace(/^\.\//, "");
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    throw new ClientError("FORBIDDEN", "Path escapes the task workspace boundary.");
  }
  if (isSensitiveRelativePath(normalized)) {
    throw new ClientError(
      "FORBIDDEN",
      `Access to sensitive path "${normalized}" is blocked in task workspaces.`,
    );
  }
  return normalized;
}

function lstatIfPresent(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function resolveContainedPath(
  workspaceRoot: string,
  relativePath: string,
  options: { allowDirectory?: boolean; requireExists?: boolean } = {},
): { normalizedPath: string; absolutePath: string } {
  const normalizedPath = normalizeRepoRelativePath(relativePath);
  const canonicalRoot = realpathSync(workspaceRoot);
  const candidatePath = path.resolve(canonicalRoot, normalizedPath);
  if (candidatePath !== canonicalRoot && !candidatePath.startsWith(`${canonicalRoot}${path.sep}`)) {
    throw new ClientError("FORBIDDEN", "Path escapes the task workspace boundary.");
  }

  const segments = normalizedPath.split("/");
  let currentPath = canonicalRoot;
  for (let index = 0; index < segments.length; index += 1) {
    currentPath = path.join(currentPath, segments[index]!);
    const entryStat = lstatIfPresent(currentPath);
    if (!entryStat) {
      if (options.requireExists) {
        throw new ClientError("NOT_FOUND", `File "${normalizedPath}" does not exist in workspace.`);
      }
      break;
    }
    if (entryStat.isSymbolicLink()) {
      throw new ClientError(
        "FORBIDDEN",
        `Symlink traversal is not allowed in task workspaces ("${normalizedPath}").`,
      );
    }
    const isLastSegment = index === segments.length - 1;
    if (!isLastSegment && !entryStat.isDirectory()) {
      throw new ClientError(
        "BAD_REQUEST",
        `Parent path component in "${normalizedPath}" is not a directory.`,
      );
    }
    if (isLastSegment) {
      if (!options.allowDirectory && entryStat.isDirectory()) {
        throw new ClientError("BAD_REQUEST", `Path "${normalizedPath}" is a directory.`);
      }
      if (!entryStat.isDirectory() && !entryStat.isFile()) {
        throw new ClientError("FORBIDDEN", `Path "${normalizedPath}" is not a regular file.`);
      }
    }
  }

  return { normalizedPath, absolutePath: candidatePath };
}

function globRuleToRegExp(rule: string): RegExp {
  const escaped = rule
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`);
}

export function matchesWriteScope(relativePath: string, writeScope: readonly string[]): boolean {
  if (writeScope.length === 0) return false;
  const normalizedTarget = normalizeRepoRelativePath(relativePath);
  for (const rawRule of writeScope) {
    const trimmed = rawRule.replace(/\\/g, "/").trim().replace(/^\.\//, "");
    if (!trimmed) continue;
    if (trimmed === "*" || trimmed === "**" || trimmed === ".") return true;
    const withoutTrailingSlash = trimmed.replace(/\/+$/, "");
    if (trimmed.includes("*")) {
      if (globRuleToRegExp(trimmed).test(normalizedTarget)) return true;
      continue;
    }
    if (
      normalizedTarget === withoutTrailingSlash ||
      normalizedTarget.startsWith(`${withoutTrailingSlash}/`)
    ) {
      return true;
    }
  }
  return false;
}

export function assertPathInWriteScope(relativePath: string, writeScope: readonly string[]): void {
  if (!matchesWriteScope(relativePath, writeScope)) {
    throw new ClientError(
      "FORBIDDEN",
      `Path "${relativePath}" is outside the approved plan write scope.`,
    );
  }
}

export function assertNoCredentialsInText(
  text: string,
  extraSecrets: readonly string[] = [],
): void {
  for (const pattern of CREDENTIAL_TEXT_PATTERNS) {
    if (pattern.test(text)) {
      throw new ClientError(
        "BAD_REQUEST",
        "Content appears to contain credentials or private key material and was blocked.",
      );
    }
  }
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 8 && text.includes(secret)) {
      throw new ClientError(
        "BAD_REQUEST",
        "Content contains a protected secret value and was blocked.",
      );
    }
  }
}

export function redactWorkspaceText(text: string, extraSecrets: readonly string[] = []): string {
  let redacted = extraSecrets.length > 0 ? redactSecrets(text, [...extraSecrets]) : text;
  for (const pattern of CREDENTIAL_TEXT_PATTERNS) {
    redacted = redacted.replace(new RegExp(pattern.source, "g"), "[REDACTED_CREDENTIAL]");
  }
  return redacted;
}

export function isBuiltinPatchWhitespaceCheck(check: ProjectCheckCommand): boolean {
  return (
    check.name.trim() === BUILTIN_PATCH_WHITESPACE_CHECK_NAME &&
    check.command.trim() === "builtin" &&
    check.args.length === 1 &&
    check.args[0] === BUILTIN_PATCH_WHITESPACE_CHECK_NAME &&
    !check.cwd
  );
}

export function validateProjectCheckCommand(check: ProjectCheckCommand): ProjectCheckCommand {
  if (isBuiltinPatchWhitespaceCheck(check)) {
    return { ...BUILTIN_PATCH_WHITESPACE_CHECK };
  }
  const name = check.name.trim();
  const command = check.command.trim();
  if (!name) throw new ClientError("BAD_REQUEST", "Check name is required.");
  if (!command || command.includes("/") || command.includes("\\") || /\s/.test(command)) {
    throw new ClientError(
      "FORBIDDEN",
      `Check command "${command}" must be a bare allowlisted executable name.`,
    );
  }
  const lowered = command.toLowerCase();
  if (FORBIDDEN_CHECK_BINARIES.has(lowered) || !ALLOWED_CHECK_BINARIES.has(lowered)) {
    throw new ClientError(
      "FORBIDDEN",
      `Check command "${command}" is not in the workspace check allowlist.`,
    );
  }
  const args = check.args.map((arg) => {
    if (arg.includes("\0")) {
      throw new ClientError("BAD_REQUEST", "Check arguments cannot contain null bytes.");
    }
    return arg;
  });
  if (
    (lowered === "node" || lowered === "python3") &&
    args.some((arg) => arg === "-e" || arg === "--eval" || arg === "-c" || arg === "-p")
  ) {
    throw new ClientError(
      "FORBIDDEN",
      `Inline code evaluation flags are not permitted in "${command}" checks.`,
    );
  }
  if (lowered === "git") {
    const subcommand = args[0]?.trim() ?? "";
    if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
      throw new ClientError(
        "FORBIDDEN",
        `Only read-only git subcommands are permitted in checks, not "${subcommand}".`,
      );
    }
  }
  const normalizedCwd = check.cwd ? normalizeRepoRelativePath(check.cwd) : undefined;
  return {
    name,
    command,
    args,
    ...(normalizedCwd ? { cwd: normalizedCwd } : {}),
  };
}

function checkCommandsEqual(left: ProjectCheckCommand, right: ProjectCheckCommand): boolean {
  if (left.name !== right.name) return false;
  if (left.command !== right.command) return false;
  if ((left.cwd ?? "") !== (right.cwd ?? "")) return false;
  if (left.args.length !== right.args.length) return false;
  return left.args.every((arg, index) => arg === right.args[index]);
}

export function resolveAuthorizedProjectChecks(
  authorizedChecks: readonly ProjectCheckCommand[],
  requestedChecks?: readonly ProjectCheckCommand[],
): ProjectCheckCommand[] {
  if (!requestedChecks) {
    return authorizedChecks.map((check) => ({ ...check, args: [...check.args] }));
  }
  const seenNames = new Set<string>();
  const resolved: ProjectCheckCommand[] = [];
  for (const rawCheck of requestedChecks) {
    const validated = validateProjectCheckCommand(rawCheck);
    if (seenNames.has(validated.name)) {
      throw new ClientError("BAD_REQUEST", `Duplicate check name "${validated.name}".`);
    }
    const allowedMatch = authorizedChecks.find((allowed) => checkCommandsEqual(allowed, validated));
    if (!allowedMatch) {
      throw new ClientError(
        "FORBIDDEN",
        `Custom check definition "${validated.name}" is not permitted. Only server-detected repository checks and the built-in "${BUILTIN_PATCH_WHITESPACE_CHECK_NAME}" check are allowed.`,
      );
    }
    seenNames.add(validated.name);
    resolved.push({ ...allowedMatch, args: [...allowedMatch.args] });
  }
  return resolved;
}

export function assertSafeGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    trimmed.includes("\0") ||
    /[\s~^:?*[\]\\]/.test(trimmed)
  ) {
    throw new ClientError("BAD_REQUEST", `Invalid Git reference "${ref}".`);
  }
  return trimmed;
}

function isGitRepositoryDir(dirPath: string): boolean {
  return lstatIfPresent(path.join(dirPath, ".git")) !== null;
}

function parseDirectNodeTestScript(
  scriptName: string,
  scriptBody: string,
): ProjectCheckCommand | null {
  if (SHELL_METACHAR_PATTERN.test(scriptBody)) return null;
  const tokens = scriptBody.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 3 || tokens[0] !== "node" || tokens[1] !== "--test") return null;
  const testTargets: string[] = [];
  for (const token of tokens.slice(2)) {
    if (token.startsWith("-")) return null;
    try {
      testTargets.push(normalizeRepoRelativePath(token));
    } catch {
      return null;
    }
  }
  return {
    name: scriptName,
    command: "node",
    args: ["--test", ...testTargets],
  };
}

async function inspectAuthorizedChecksAtCommit(repoPath: string, commit: string) {
  const authorizedChecks: ProjectCheckCommand[] = [{ ...BUILTIN_PATCH_WHITESPACE_CHECK }];
  const legacyOversizedPnpmLockChecks: ProjectCheckCommand[] = [];
  const catalog = { authorizedChecks, legacyOversizedPnpmLockChecks };
  const sizes = new Map<string, number>();
  let scripts: Record<string, unknown>;
  try {
    const safeCommit = assertSafeGitRef(commit);
    const { stdout: tree } = await execFileAsync(
      "git",
      safeGitArgs(
        repoPath,
        ["ls-tree", "-l", "-z", safeCommit, "--", "package.json", "pnpm-lock.yaml"],
        { literalPathspecs: true },
      ),
      { env: safeGitEnv(), timeout: 5_000, maxBuffer: 64 * 1024 },
    );
    for (const entry of tree.split("\0")) {
      const match = /^100(?:644|755) blob [0-9a-f]+ +(\d+)\t(package\.json|pnpm-lock\.yaml)$/.exec(
        entry,
      );
      if (match) sizes.set(match[2]!, Number(match[1]));
    }
    const packageSize = sizes.get("package.json");
    if (!packageSize || packageSize > MAX_REGULAR_BLOB_BYTES) return catalog;
    const { stdout } = await execFileAsync(
      "git",
      safeGitArgs(repoPath, ["show", `${safeCommit}:package.json`]),
      { env: safeGitEnv(), timeout: 5_000, maxBuffer: MAX_REGULAR_BLOB_BYTES },
    );
    scripts = JSON.parse(stdout)?.scripts ?? {};
  } catch {
    return catalog;
  }
  const lockSize = sizes.get("pnpm-lock.yaml");
  const packageRunner = lockSize === undefined ? "npm" : "pnpm";
  for (const scriptName of ["test", "check", "typecheck", "lint", "checks"]) {
    const scriptBody = scripts[scriptName];
    if (typeof scriptBody !== "string" || scriptBody.trim().length === 0) continue;
    const directNodeTest = parseDirectNodeTestScript(scriptName, scriptBody);
    if (directNodeTest) {
      authorizedChecks.push(directNodeTest);
    } else {
      const check = { name: scriptName, command: packageRunner, args: ["run", scriptName] };
      authorizedChecks.push(check);
      if (lockSize !== undefined && lockSize > MAX_REGULAR_BLOB_BYTES) {
        legacyOversizedPnpmLockChecks.push({ ...check, command: "npm" });
      }
    }
  }
  return catalog;
}

export async function detectAuthorizedChecksAtCommit(
  repoPath: string,
  commit: string,
): Promise<ProjectCheckCommand[]> {
  const { authorizedChecks } = await inspectAuthorizedChecksAtCommit(repoPath, commit);
  return authorizedChecks;
}

export async function resolveSavedProjectCheckAtCommit(
  repoPath: string,
  commit: string,
  savedCheck: ProjectCheckCommand,
): Promise<ProjectCheckCommand> {
  const { authorizedChecks, legacyOversizedPnpmLockChecks } = await inspectAuthorizedChecksAtCommit(
    repoPath,
    commit,
  );
  const allowedChecks = [...authorizedChecks, ...legacyOversizedPnpmLockChecks];
  const [trustedCheck] = resolveAuthorizedProjectChecks(allowedChecks, [savedCheck]);
  return trustedCheck!;
}

async function inspectGitRepository(
  repositoryKey: string,
  repoPath: string,
): Promise<AuthorizedRepository | null> {
  try {
    const env = safeGitEnv();
    const { stdout: headCommitRaw } = await execFileAsync(
      "git",
      safeGitArgs(repoPath, ["rev-parse", "HEAD"]),
      { env, timeout: 5_000 },
    );
    const headCommit = headCommitRaw.trim();
    if (!/^[0-9a-f]{40}$/i.test(headCommit)) return null;
    let defaultBaseRef = "HEAD";
    try {
      const { stdout: branchRaw } = await execFileAsync(
        "git",
        safeGitArgs(repoPath, ["symbolic-ref", "--short", "HEAD"]),
        { env, timeout: 5_000 },
      );
      if (branchRaw.trim()) defaultBaseRef = branchRaw.trim();
    } catch {
      defaultBaseRef = "HEAD";
    }
    const detectedChecks = await detectAuthorizedChecksAtCommit(repoPath, headCommit);
    return {
      repositoryKey,
      displayName: path.basename(repoPath),
      defaultBaseRef,
      defaultBaseCommit: headCommit,
      detectedChecks,
    };
  } catch {
    return null;
  }
}

export async function listAuthorizedRepositories(
  roots: readonly string[],
): Promise<Array<AuthorizedRepository & { canonicalPath: string }>> {
  const results: Array<AuthorizedRepository & { canonicalPath: string }> = [];
  const seenPaths = new Set<string>();
  const usedKeys = new Set<string>();

  const makeUniqueKey = (candidate: string) => {
    let key = candidate.replace(/[^A-Za-z0-9._/-]/g, "-");
    if (!usedKeys.has(key)) {
      usedKeys.add(key);
      return key;
    }
    let suffix = 2;
    while (usedKeys.has(`${key}-${suffix}`)) suffix += 1;
    key = `${key}-${suffix}`;
    usedKeys.add(key);
    return key;
  };

  for (const root of roots) {
    if (!existsSync(root)) continue;
    const canonicalRoot = realpathSync(root);
    if (isGitRepositoryDir(canonicalRoot)) {
      if (!seenPaths.has(canonicalRoot)) {
        seenPaths.add(canonicalRoot);
        const key = makeUniqueKey(path.basename(canonicalRoot));
        const inspected = await inspectGitRepository(key, canonicalRoot);
        if (inspected) results.push({ ...inspected, canonicalPath: canonicalRoot });
      }
      continue;
    }
    let entries: string[] = [];
    try {
      entries = readdirSync(canonicalRoot).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith(".")) continue;
      const childPath = path.join(canonicalRoot, entry);
      const childStat = lstatIfPresent(childPath);
      if (!childStat || childStat.isSymbolicLink() || !childStat.isDirectory()) continue;
      const canonicalChild = realpathSync(childPath);
      if (!canonicalChild.startsWith(`${canonicalRoot}${path.sep}`)) continue;
      if (!isGitRepositoryDir(canonicalChild) || seenPaths.has(canonicalChild)) continue;
      seenPaths.add(canonicalChild);
      const key = makeUniqueKey(`${path.basename(canonicalRoot)}/${entry}`);
      const inspected = await inspectGitRepository(key, canonicalChild);
      if (inspected) results.push({ ...inspected, canonicalPath: canonicalChild });
    }
  }
  return results;
}

export async function resolveAuthorizedRepository(
  roots: readonly string[],
  repositoryKey: string,
): Promise<AuthorizedRepository & { canonicalPath: string }> {
  const trimmedKey = repositoryKey.trim();
  if (!trimmedKey || trimmedKey.includes("..") || path.isAbsolute(trimmedKey)) {
    throw new ClientError("FORBIDDEN", "Repository key is not authorized.");
  }
  const authorized = await listAuthorizedRepositories(roots);
  const match = authorized.find((repo) => repo.repositoryKey === trimmedKey);
  if (!match) {
    throw new ClientError(
      "FORBIDDEN",
      `Repository "${trimmedKey}" is not in the server's authorized workspace roots.`,
    );
  }
  return match;
}
