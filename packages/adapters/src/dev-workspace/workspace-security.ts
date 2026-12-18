import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { AuthorizedRepository, ProjectCheckCommand } from "@rakazo/contracts";
import { ClientError, redactSecrets } from "@rakazo/core";

const execFileAsync = promisify(execFile);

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
    // Allow example env templates such as .env.example or .env.sample.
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
  // Walk up to the nearest existing ancestor and verify its realpath stays inside canonicalRoot.
  let probe = candidatePath;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    const canonicalProbe = realpathSync(probe);
    if (
      canonicalProbe !== canonicalRoot &&
      !canonicalProbe.startsWith(`${canonicalRoot}${path.sep}`)
    ) {
      throw new ClientError("FORBIDDEN", "Symlink escapes the task workspace boundary.");
    }
  }
  if (existsSync(candidatePath)) {
    const stat = lstatSync(candidatePath);
    if (stat.isSymbolicLink()) {
      const targetReal = realpathSync(candidatePath);
      if (targetReal !== canonicalRoot && !targetReal.startsWith(`${canonicalRoot}${path.sep}`)) {
        throw new ClientError("FORBIDDEN", "Symlink escapes the task workspace boundary.");
      }
    }
    if (!options.allowDirectory && stat.isDirectory()) {
      throw new ClientError("BAD_REQUEST", `Path "${normalizedPath}" is a directory.`);
    }
  } else if (options.requireExists) {
    throw new ClientError("NOT_FOUND", `File "${normalizedPath}" does not exist in workspace.`);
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

export function validateProjectCheckCommand(check: ProjectCheckCommand): ProjectCheckCommand {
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
  if (check.cwd) {
    normalizeRepoRelativePath(check.cwd);
  }
  return {
    name,
    command,
    args,
    ...(check.cwd ? { cwd: normalizeRepoRelativePath(check.cwd) } : {}),
  };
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
  return existsSync(path.join(dirPath, ".git"));
}

function detectSafePackageChecks(repoPath: string): ProjectCheckCommand[] {
  const pkgPath = path.join(repoPath, "package.json");
  if (!existsSync(pkgPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    const scripts = parsed.scripts ?? {};
    const preferred = ["test", "check", "typecheck", "lint", "checks"];
    const detected: ProjectCheckCommand[] = [];
    const runner = existsSync(path.join(repoPath, "pnpm-lock.yaml")) ? "pnpm" : "npm";
    for (const scriptName of preferred) {
      if (typeof scripts[scriptName] === "string" && scripts[scriptName].trim().length > 0) {
        detected.push({
          name: scriptName,
          command: runner,
          args: runner === "pnpm" ? ["run", scriptName] : ["run", scriptName],
        });
      }
    }
    return detected;
  } catch {
    return [];
  }
}

async function inspectGitRepository(
  repositoryKey: string,
  repoPath: string,
): Promise<AuthorizedRepository | null> {
  try {
    const env = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const { stdout: headCommitRaw } = await execFileAsync(
      "git",
      ["-C", repoPath, "rev-parse", "HEAD"],
      {
        env,
        timeout: 5_000,
      },
    );
    const headCommit = headCommitRaw.trim();
    if (!/^[0-9a-f]{40}$/i.test(headCommit)) return null;
    let defaultBaseRef = "HEAD";
    try {
      const { stdout: branchRaw } = await execFileAsync(
        "git",
        ["-C", repoPath, "symbolic-ref", "--short", "HEAD"],
        { env, timeout: 5_000 },
      );
      if (branchRaw.trim()) defaultBaseRef = branchRaw.trim();
    } catch {
      defaultBaseRef = "HEAD";
    }
    return {
      repositoryKey,
      displayName: path.basename(repoPath),
      defaultBaseRef,
      defaultBaseCommit: headCommit,
      detectedChecks: detectSafePackageChecks(repoPath),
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
      try {
        const canonicalChild = realpathSync(childPath);
        if (!canonicalChild.startsWith(`${canonicalRoot}${path.sep}`)) continue;
        if (!isGitRepositoryDir(canonicalChild) || seenPaths.has(canonicalChild)) continue;
        seenPaths.add(canonicalChild);
        const key = makeUniqueKey(`${path.basename(canonicalRoot)}/${entry}`);
        const inspected = await inspectGitRepository(key, canonicalChild);
        if (inspected) results.push({ ...inspected, canonicalPath: canonicalChild });
      } catch {}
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
