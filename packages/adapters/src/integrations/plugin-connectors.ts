/** Portable plugin parsing plus a bounded, public-GitHub acquisition adapter.
 * No repository code is executed and no files are written to the host. */
import { createHash } from "node:crypto";
import { McpServerConfigInput, trimEndChars, trimStartChars } from "@rakazo/contracts";
import {
  buildSkillMd,
  deadlineSignal,
  findSkillByName,
  isAbortError,
  isRecord,
  isTimeoutError,
  parseSkillMd,
} from "@rakazo/core";
import { z } from "zod";
import { BUILTIN_AGENT_SKILLS } from "../tools/builtin-skills.prompt.js";
import { fetchSafeWebText } from "../web/web-ssrf.js";
import { assertNoSensitiveQuery } from "./connector-http.js";
import {
  isAgentSkillResourcePath,
  isSkillDocumentPath,
  isWithinSkillFolder,
  ownedBySkill,
  referencedSkillResources,
  skillFolder,
} from "./plugin-skill-resources.js";
import { parsePluginSource, pluginSourceErrorMessage, safePath } from "./plugin-source.js";

export { parsePluginSource, pluginSourceErrorMessage };

export type PluginSourceRef = { gitUrl: string; ref?: string; subdir?: string };
export type PluginRepoFile = { path: string; content: string; blobSha?: string };
type PluginRepoFetchOptions = {
  /** Skip downloading skill companion file bodies; validate and digest them from git tree metadata. */
  previewOnly?: boolean;
};
export type PluginRepoFetcher = (
  ref: PluginSourceRef,
  signal?: AbortSignal,
  options?: PluginRepoFetchOptions,
) => Promise<{ files: PluginRepoFile[]; resolvedSha: string }>;
export type PluginSkillEntry = {
  name: string;
  description: string;
  content: string;
  /** Text files beside SKILL.md, keyed by their path relative to the skill folder. */
  files?: Record<string, string>;
};
export type PluginMcpServerEntry = {
  name: string;
  transport: "streamable_http" | "sse";
  endpoint: string;
  headers: Record<string, string>;
};
export type PluginSkippedEntry = {
  kind:
    | "mcp_stdio"
    | "mcp_invalid"
    | "skill_invalid"
    | "editor_only"
    | "unsupported_transport"
    | "unsupported_field";
  name: string;
  reason: string;
};
export type ParsedPlugin = {
  format: "agent-plugins" | "agent-skills" | "cursor" | "grok" | "claude" | "codex";
  name: string;
  version: string | null;
  description: string;
  author: string | null;
  homepage: string | null;
  repository: string | null;
  license: string | null;
  keywords: string[];
  resolvedSha: string;
  digest: string;
  /** Body-based digest for existing installs recorded before blob-SHA companion digests. */
  legacyDigest?: string;
  skills: PluginSkillEntry[];
  mcpServers: PluginMcpServerEntry[];
  skipped: PluginSkippedEntry[];
  /** Skills left out because a built-in skill has the same name. */
  builtinNames: string[];
};

/** Fetched component files; other paths are only listed. */
const MAX_FILES = 350;
/** A larger bounded fetch budget for catalogs containing many independent skills. */
const MAX_CATALOG_FILES = 4000;
const MAX_CATALOG_SKILLS = 500;
const MAX_TREE_ENTRIES = 5000;
const FETCH_CONCURRENCY = 20;
const MAX_CATALOG_FETCH_CONCURRENCY = 16;
const CATALOG_FETCH_TIMEOUT_MS = 60_000;
const MAX_BYTES = 8_000_000;
const MAX_CATALOG_BYTES = 30_000_000;
const MAX_FILE_BYTES = 100_000;
/** Larger per-file cap for skill companion scripts and references. */
const MAX_SKILL_RESOURCE_BYTES = 512_000;
const HIDDEN_PLUGIN_MANIFEST = /^\.[^/]+-plugin\/plugin\.json$/;
const FULL_SHA = /^[a-f0-9]{40}$/;
const SCHEMAS = new Set([
  "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
]);
/** Legacy manifests by the app that defines them; the first one a plugin has is the one read. */
const LEGACY_MANIFESTS = {
  ".cursor-plugin/plugin.json": "cursor",
  ".grok-plugin/plugin.json": "grok",
  ".claude-plugin/plugin.json": "claude",
  ".codex-plugin/plugin.json": "codex",
} as const satisfies Record<string, ParsedPlugin["format"]>;
const MANIFESTS = ["plugin.json", ...Object.keys(LEGACY_MANIFESTS)];
/** Parts that only run inside an editor or execute the plugin's own code on the host. */
const UNSUPPORTED_DIRS = new Set(["rules", "hooks", "automations"]);
const UNSUPPORTED_FILES = new Set([".lsp.json"]);
const AGENT_FILE = /^agents\/([^/]+)\.md$/;
const SKILL_COMPANION = /^skills\/[^/]+\/(?!SKILL\.md$).+/;
/** Plugin skill companions accept text references and scripts; binary assets are excluded. */
const SKILL_TEXT_FILE = /\.(md|mdx|txt|json|ya?ml|csv)$/i;
const MAX_AGENT_SKILL_FILES = 300;
const MAX_AGENT_SKILL_FILES_BYTES = 8_000_000;
export const MAX_SKILL_FILES = 40;
const OVERSIZED_FILE = "\u0000";
/** A link or submodule is never followed; a skill that contains one does not install. */
const UNREADABLE_FILE = "\u0001";
/** A listed Agent Skills file that was outside the bounded catalog preview. */
const UNFETCHED_FILE = "\u0002";
/** A skill companion file validated from git tree metadata during preview; downloaded on install. */
const PREVIEW_COMPANION_FILE = "\u0003";
/** A whole component (skill folder, agent, command, MCP config or manifest) that is a link. */
const UNREADABLE_COMPONENT =
  /^(skills\/[^/]+|agents\/[^/]+|commands\/[^/]+|\.?mcp\.json|plugin\.json|\.[a-z-]+-plugin(\/plugin\.json)?)$/;
export const MAX_SKILL_FILES_BYTES = 400_000;
// Underscore files beside commands are shared notes, not commands of their own.
const COMMAND_FILE = /^commands\/([^/_][^/]*)\.md$/;
const manifestSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
  version: z.string().optional(),
  description: z.string().optional(),
  author: z
    .object({
      name: z.string().optional(),
      email: z.string().optional(),
      url: z.string().optional(),
    })
    .strict()
    .optional(),
  homepage: z.string().optional(),
  repository: z.string().optional(),
  license: z.string().optional(),
  keywords: z.array(z.string()).optional(),
});

/** Provider seam for deterministic tests. The default always uses the DNS-pinned,
 * redirect-checked web fetch with per-response byte limits. */
export type PluginTextReader = (
  url: string,
  maxBytes: number,
  signal?: AbortSignal,
) => Promise<string>;
/**
 * Anonymous calls to the GitHub API share a small hourly quota per address, so an operator can
 * set a token for them. It goes to that API only, and the fetch drops it on a redirect elsewhere.
 */
export function pluginSourceHeaders(
  url: string,
  token = process.env.PLUGIN_GITHUB_TOKEN?.trim(),
): Record<string, string> | undefined {
  return token && new URL(url).origin === "https://api.github.com"
    ? { authorization: `Bearer ${token}` }
    : undefined;
}

export const readPublicPluginText: PluginTextReader = async (url, maxBytes, signal) =>
  (await fetchSafeWebText(url, { maxBytes, signal, headers: pluginSourceHeaders(url) })).body;

/** An unauthenticated caller may only preview repositories that GitHub serves anonymously. */
export const fetchAnonymousGitHubRepo: PluginRepoFetcher = (ref, signal, options) =>
  fetchGitHubRepo(
    ref,
    signal,
    async (url, maxBytes, signal) => (await fetchSafeWebText(url, { maxBytes, signal })).body,
    options,
  );

export async function fetchGitHubRepo(
  ref: PluginSourceRef,
  signal?: AbortSignal,
  readOrOptions?: PluginTextReader | PluginRepoFetchOptions,
  maybeOptions?: PluginRepoFetchOptions,
): ReturnType<PluginRepoFetcher> {
  const read = typeof readOrOptions === "function" ? readOrOptions : readPublicPluginText;
  const options = typeof readOrOptions === "function" ? maybeOptions : readOrOptions;
  const url = new URL(ref.gitUrl);
  if (url.hostname !== "github.com")
    throw new Error("Only public github.com plugin sources are supported right now");
  const repo = url.pathname;
  const deadline = deadlineSignal(30_000, signal);
  // The list endpoint omits the changed files and patches a single-commit lookup includes.
  const query = new URLSearchParams({ per_page: "1", ...(ref.ref ? { sha: ref.ref } : {}) });
  const [commit] = JSON.parse(
    await read(`https://api.github.com/repos${repo}/commits?${query}`, 512_000, deadline),
  ) as Array<{ sha?: string; commit?: { tree?: { sha?: string } } } | undefined>;
  const sha = commit?.sha;
  if (!sha || !FULL_SHA.test(sha)) throw new Error("Could not resolve plugin commit SHA");
  if (ref.ref && FULL_SHA.test(ref.ref) && ref.ref !== sha)
    throw new Error("Plugin commit SHA did not match the requested pin");
  const treeSha = commit?.commit?.tree?.sha;
  if (!treeSha || !FULL_SHA.test(treeSha)) throw new Error("Could not resolve plugin tree");
  const tree = JSON.parse(
    await read(
      `https://api.github.com/repos${repo}/git/trees/${treeSha}?recursive=1`,
      MAX_BYTES,
      deadline,
    ),
  ) as {
    truncated?: boolean;
    tree?: Array<{ path: string; type: string; mode: string; size?: number; sha?: string }>;
  };
  if (tree.truncated || !Array.isArray(tree.tree))
    throw new Error("Plugin repository tree is incomplete");
  const prefix = ref.subdir ? `${ref.subdir}/` : "";
  const selected = tree.tree.filter((entry) => entry.path.startsWith(prefix));
  const entries = selected
    .filter((entry) => {
      safePath(entry.path.slice(prefix.length));
      return entry.type === "blob" && entry.mode !== "120000";
    })
    .map((entry) => ({
      ...entry,
      path: entry.path.slice(prefix.length),
      absolutePath: entry.path,
    }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  if (entries.length > MAX_TREE_ENTRIES) throw new Error("Plugin directory has too many files");
  const listedSkillDocuments = entries.filter((entry) => isSkillDocumentPath(entry.path));
  const hasManifest = entries.some((entry) => MANIFESTS.includes(entry.path));
  const rootSkill = listedSkillDocuments.find((entry) => entry.path === "SKILL.md");
  const singleSkillMode = !hasManifest && rootSkill !== undefined;
  const catalogMode =
    !hasManifest &&
    !singleSkillMode &&
    listedSkillDocuments.some((entry) => entry.path !== "SKILL.md");
  const skillDocuments = hasManifest
    ? listedSkillDocuments.filter((entry) => /^skills\/[^/]+\/SKILL\.md$/.test(entry.path))
    : singleSkillMode
      ? [rootSkill]
      : listedSkillDocuments;
  const nestedSkillFolders = singleSkillMode
    ? listedSkillDocuments
        .filter((entry) => entry !== rootSkill)
        .map((entry) => skillFolder(entry.path))
    : [];
  const isInsideNestedSkill = (path: string) =>
    nestedSkillFolders.some((folder) => path.startsWith(folder));
  if (catalogMode && skillDocuments.length > MAX_CATALOG_SKILLS)
    throw new Error("Skill catalog has too many skills");
  const contentDeadline = catalogMode ? deadlineSignal(CATALOG_FETCH_TIMEOUT_MS, signal) : deadline;

  const contents = new Map<string, string>();
  const companionBlobShas = new Map<string, string>();
  const entryByPath = new Map(entries.map((entry) => [entry.path, entry]));
  for (const entry of selected) {
    const path = entry.path.slice(prefix.length);
    if (singleSkillMode && isInsideNestedSkill(path)) continue;
    if (entry.mode === "120000" || entry.type === "commit") {
      contents.set(entry.path, UNREADABLE_FILE);
      continue;
    }
    if (entry.type !== "blob") continue;
    const belongsToSkill = skillDocuments.some((skill) =>
      isWithinSkillFolder(path, skillFolder(skill.path)),
    );
    contents.set(entry.path, belongsToSkill ? UNFETCHED_FILE : "");
  }

  let total = 0;
  let fetched = 0;
  const wanted: string[] = [];
  const addWanted = (path: string, maxFiles: number) => {
    const entry = entryByPath.get(path);
    if (!entry) return false;
    if ((entry.size ?? 0) > fileByteLimit(path)) {
      if (!hasManifest) {
        contents.set(entry.absolutePath, UNFETCHED_FILE);
        return false;
      }
      if (SKILL_COMPANION.test(path)) {
        contents.set(entry.absolutePath, OVERSIZED_FILE);
        return false;
      }
      throw new Error("Plugin file is too large");
    }
    if (fetched >= maxFiles) {
      contents.set(entry.absolutePath, catalogMode ? UNFETCHED_FILE : "");
      return false;
    }
    fetched++;
    wanted.push(entry.absolutePath);
    return true;
  };

  for (const entry of entries) {
    const path = entry.path;
    if (singleSkillMode && isInsideNestedSkill(path)) continue;
    const standardComponent = hasManifest && isFetchedComponent(path);
    const skillDocument =
      (hasManifest && /^skills\/[^/]+\/SKILL\.md$/.test(path)) ||
      (!hasManifest && (singleSkillMode ? path === "SKILL.md" : isSkillDocumentPath(path)));
    if (standardComponent || skillDocument) {
      const limit = catalogMode ? MAX_CATALOG_FILES : MAX_FILES;
      if (!addWanted(path, limit) && !catalogMode && (entry.size ?? 0) <= fileByteLimit(path)) {
        throw new Error("Plugin directory has too many files");
      }
    }
  }
  const download = async (paths: readonly string[]) => {
    const queue = [...paths];
    const concurrency = catalogMode ? MAX_CATALOG_FETCH_CONCURRENCY : FETCH_CONCURRENCY;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
          const relativePath = path.slice(prefix.length);
          const body = await read(
            `https://raw.githubusercontent.com${repo}/${sha}/${path.split("/").map(encodeURIComponent).join("/")}`,
            fileByteLimit(relativePath),
            contentDeadline,
          );
          const expected = companionBlobShas.get(path);
          if (expected && FULL_SHA.test(expected)) {
            const actual = createHash("sha1")
              .update(`blob ${Buffer.byteLength(body)}\0`)
              .update(body)
              .digest("hex");
            if (actual !== expected)
              throw new Error("Plugin companion file did not match the repository tree");
          }
          total += Buffer.byteLength(body);
          if (total > (catalogMode ? MAX_CATALOG_BYTES : MAX_BYTES))
            throw new Error("Plugin content is too large");
          contents.set(path, body);
        }
      }),
    );
  };

  await download(wanted);

  if (skillDocuments.length > 0) {
    const resourceWanted: string[] = [];
    const scheduled = new Set<string>();
    const resources = new Map<string, string[]>();
    const documents = new Set(skillDocuments.map((document) => document.path));
    for (const skill of skillDocuments) {
      const parsed = parseSkillMd(contents.get(skill.absolutePath) ?? "");
      if ("error" in parsed) continue;
      const folder = skillFolder(skill.path);
      const siblings = entries
        .filter((entry) => ownedBySkill(entry.path, skill.path, documents))
        .map((entry) => (folder ? entry.path.slice(folder.length) : entry.path));
      const referenced = referencedSkillResources(parsed.body, siblings);
      if (referenced.length) resources.set(skill.path, referenced);
    }

    const maxResourceFiles = catalogMode ? MAX_CATALOG_FILES : MAX_FILES;
    const maxResourceBytes = catalogMode ? MAX_CATALOG_BYTES : MAX_BYTES;
    let catalogBytes = total;
    for (const [skillPath, paths] of [...resources].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    )) {
      const skill = skillDocuments.find((entry) => entry.path === skillPath);
      if (!skill) continue;
      const folder = skillFolder(skill.path);
      const candidates = paths
        .map((path) => entryByPath.get(folder ? `${folder}${path}` : path))
        .filter((entry): entry is (typeof entries)[number] => {
          if (!entry || scheduled.has(entry.absolutePath)) return false;
          return (
            contents.get(entry.absolutePath) === UNFETCHED_FILE &&
            isAgentSkillResourcePath(folder ? entry.path.slice(folder.length) : entry.path)
          );
        });
      const fetchableCandidates = candidates.filter(
        (entry) => (entry.size ?? 0) <= fileByteLimit(entry.path),
      );
      const candidateBytes = fetchableCandidates.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
      if (
        candidates.length > MAX_AGENT_SKILL_FILES ||
        candidateBytes > MAX_AGENT_SKILL_FILES_BYTES ||
        fetched + fetchableCandidates.length > maxResourceFiles ||
        catalogBytes + candidateBytes > maxResourceBytes
      ) {
        continue;
      }
      for (const entry of fetchableCandidates) {
        fetched++;
        if (entry.sha) companionBlobShas.set(entry.absolutePath, entry.sha);
        if (options?.previewOnly && entry.sha && typeof entry.size === "number") {
          contents.set(entry.absolutePath, PREVIEW_COMPANION_FILE);
        } else {
          resourceWanted.push(entry.absolutePath);
        }
        scheduled.add(entry.absolutePath);
      }
      catalogBytes += candidateBytes;
    }
    if (resourceWanted.length) await download(resourceWanted);
  }

  // Parallel downloads finish in any order; parsing must not depend on it.
  const files = [...contents]
    .map(([path, content]) => {
      const blobSha = companionBlobShas.get(path);
      return blobSha ? { path, content, blobSha } : { path, content };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, resolvedSha: sha };
}

function companionRefusal(companions: Array<[string, string]>): string | null {
  if (companions.some(([path]) => !isAgentSkillResourcePath(path)))
    return "Skills with binary or unsupported files are not supported";
  if (companions.length > MAX_AGENT_SKILL_FILES) return "Skill has too many files";
  if (companions.some(([, text]) => text === UNREADABLE_FILE))
    return "Skills with links or submodules are not supported";
  if (companions.some(([, text]) => text === OVERSIZED_FILE)) return "Skill files are too large";
  const bytes = companions.reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0);
  if (bytes > MAX_AGENT_SKILL_FILES_BYTES) return "Skill files are too large";
  return null;
}

function collectSkills(
  files: Map<string, string>,
  skipped: PluginSkippedEntry[],
  names: Set<string>,
  agentSkillBundle = false,
): PluginSkillEntry[] {
  const skills: PluginSkillEntry[] = [];
  const documents = new Set([...files.keys()].filter(isSkillDocumentPath));
  for (const [path, content] of files) {
    if (
      !isSkillDocumentPath(path) ||
      (!agentSkillBundle && !/^skills\/[^/]+\/SKILL\.md$/.test(path))
    )
      continue;
    if ([UNFETCHED_FILE, OVERSIZED_FILE, UNREADABLE_FILE].includes(content)) {
      skipped.push({
        kind: "skill_invalid",
        name: path,
        reason: "Skill content is unavailable or exceeds import limits",
      });
      continue;
    }
    const parsed = parseSkillMd(content);
    if ("error" in parsed) {
      skipped.push({ kind: "skill_invalid", name: path, reason: parsed.error });
      continue;
    }
    if (names.has(parsed.name.toLowerCase())) {
      skipped.push({
        kind: "skill_invalid",
        name: parsed.name,
        reason: "Another skill in this catalog has the same name",
      });
      continue;
    }
    const folder = skillFolder(path);
    const companions = [...files]
      .filter(([p]) => ownedBySkill(p, path, documents))
      .map(([p, text]) => [folder ? p.slice(folder.length) : p, text] as [string, string]);
    const required = new Set(
      referencedSkillResources(
        parsed.body,
        companions.map(([p]) => p),
      ),
    );
    const missing = companions.filter(
      ([relativePath, text]) =>
        required.has(relativePath) &&
        [UNFETCHED_FILE, UNREADABLE_FILE, OVERSIZED_FILE].includes(text),
    );
    if (missing.length) {
      skipped.push({
        kind: "skill_invalid",
        name: parsed.name,
        reason:
          "The skill references companion files that are unavailable or exceed the import limits",
      });
      continue;
    }
    const storedCompanions = companions.filter(([, text]) =>
      agentSkillBundle
        ? ![UNFETCHED_FILE, UNREADABLE_FILE, OVERSIZED_FILE].includes(text)
        : text !== UNFETCHED_FILE,
    );
    const refusal = companionRefusal(storedCompanions);
    // A plugin recipe whose scripts would be missing must not install half-working.
    if (refusal) {
      skipped.push({ kind: "skill_invalid", name: parsed.name, reason: refusal });
      continue;
    }
    names.add(parsed.name.toLowerCase());
    skills.push({
      name: parsed.name,
      description: parsed.description,
      content,
      ...(storedCompanions.length
        ? {
            files: Object.fromEntries(storedCompanions),
          }
        : {}),
    });
  }
  return skills;
}

/** A sub-agent becomes a skill that hands its task to `run_subagent` with the agent's
 * own instructions, so the plugin's skills can still delegate to it by name. */
function collectAgents(
  files: Map<string, string>,
  skipped: PluginSkippedEntry[],
  names: Set<string>,
): PluginSkillEntry[] {
  const out: PluginSkillEntry[] = [];
  for (const [path, content] of files) {
    if (!AGENT_FILE.test(path)) continue;
    const parsed = parseSkillMd(content);
    if ("error" in parsed) {
      skipped.push({ kind: "skill_invalid", name: path, reason: parsed.error });
      continue;
    }
    if (names.has(parsed.name.toLowerCase())) continue;
    names.add(parsed.name.toLowerCase());
    out.push({
      name: parsed.name,
      description: parsed.description,
      content: buildSkillMd({
        name: parsed.name,
        description: parsed.description,
        body: `Run this as a helper: call run_subagent with name "${parsed.name}", the task to do, and everything below as its instructions.\n\n${parsed.body}`,
      }),
    });
  }
  return out;
}

/** Slash commands are prompt templates, which is what a skill invoked with /name already is. */
function collectCommands(
  files: Map<string, string>,
  names: Set<string>,
  skipped: PluginSkippedEntry[],
): PluginSkillEntry[] {
  const out: PluginSkillEntry[] = [];
  for (const [path, content] of files) {
    const name = COMMAND_FILE.exec(path)?.[1];
    // A command named like one of the plugin's skills repeats it.
    if (!name || names.has(name.toLowerCase())) continue;
    const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
    const parsed = front
      ? parseSkillMd(`---\nname: ${name}\n${front[1]}\n---\n${content.slice(front[0].length)}`)
      : null;
    const body = parsed && !("error" in parsed) ? parsed.body : content;
    const firstLine = body
      .split("\n")
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find(Boolean);
    const description =
      (parsed && !("error" in parsed) ? parsed.description : "") || firstLine || name;
    let skill: string;
    try {
      skill = buildSkillMd({
        name,
        description: description.slice(0, 2000),
        body: body.includes("$ARGUMENTS")
          ? `$ARGUMENTS is whatever the user wrote after /${name}.\n\n${body}`
          : body,
      });
    } catch (error) {
      skipped.push({
        kind: "skill_invalid",
        name: path,
        reason: error instanceof Error ? error.message : "Invalid command",
      });
      continue;
    }
    names.add(name.toLowerCase());
    out.push({ name, description: description.slice(0, 2000), content: skill });
  }
  return out;
}

/** Domains of the apps that publish plugin catalogs. Their relays authorize only their own
 * app's accounts and OAuth clients, as do headers named for them. */
const CATALOG_VENDOR_DOMAINS = ["cursor.com", "cursor.sh", "grok.com", "x.ai"];
const CATALOG_VENDOR_HEADER = /^x-(cursor|grok|xai)-/i;

/** A server on a catalog vendor's domain, or one that sends that vendor's headers. An `auth`
 * block (handled by the caller) pins an OAuth client registered to the vendor's app, whose
 * redirect URIs are that app's. */
function catalogVendorOnly(endpoint: string, headers: Record<string, string>): boolean {
  const host = new URL(endpoint).hostname.replace(/\.$/, "");
  return (
    CATALOG_VENDOR_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`)) ||
    Object.keys(headers).some((key) => CATALOG_VENDOR_HEADER.test(key))
  );
}

function collectMcpServers(
  files: Map<string, string>,
  schema: string | undefined,
  skipped: PluginSkippedEntry[],
): PluginMcpServerEntry[] {
  const path = schema ? "mcp.json" : files.has("mcp.json") ? "mcp.json" : ".mcp.json";
  const raw = files.get(path);
  if (raw === undefined) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    doc = null;
  }
  // Some plugins list their servers without the `mcpServers` wrapper.
  const servers = isRecord(doc) ? (isRecord(doc.mcpServers) ? doc.mcpServers : doc) : null;
  if (!servers) {
    skipped.push({ kind: "mcp_invalid", name: path, reason: "Invalid MCP configuration" });
    return [];
  }
  const out: PluginMcpServerEntry[] = [];
  for (const [name, entry] of Object.entries(servers)) {
    if (name === "$schema") continue;
    if (!isRecord(entry)) {
      skipped.push({ kind: "mcp_invalid", name, reason: "Server must be an object" });
      continue;
    }
    const type = entry.type ?? (entry.command ? "stdio" : entry.url ? "http" : undefined);
    if (type === "stdio") {
      skipped.push({ kind: "mcp_stdio", name, reason: "Local MCP execution is disabled" });
      continue;
    }
    if (!["streamable-http", "http", "sse"].includes(String(type))) {
      skipped.push({ kind: "unsupported_transport", name, reason: "Unsupported MCP transport" });
      continue;
    }
    const transport = type === "sse" ? "sse" : "streamable_http";
    const config = McpServerConfigInput.safeParse({
      slug: "plugin-server",
      name: "Plugin server",
      transport,
      endpoint: entry.url,
      headers: entry.headers ?? {},
    });
    // Variables in remote config are not part of Agent Plugins core. Legacy
    // prompting is a later slice; never install unresolved credential templates.
    if (
      !config.success ||
      !("endpoint" in config.data) ||
      /\$\{/.test(JSON.stringify(entry)) ||
      typeof entry.url !== "string" ||
      !entry.url.startsWith("https://")
    ) {
      skipped.push({
        kind: "mcp_invalid",
        name,
        reason: "Invalid endpoint/headers or unresolved credential placeholders",
      });
      continue;
    }
    try {
      assertNoSensitiveQuery(config.data.endpoint);
      const names = Object.keys(config.data.headers).map((key) => key.toLowerCase());
      if (new Set(names).size !== names.length) throw new Error("Duplicate headers");
      new Headers(config.data.headers);
    } catch {
      skipped.push({
        kind: "mcp_invalid",
        name,
        reason: "Unsafe endpoint query or invalid headers",
      });
      continue;
    }
    if ("auth" in entry || catalogVendorOnly(config.data.endpoint, config.data.headers)) {
      skipped.push({ kind: "mcp_invalid", name, reason: "Works only in the catalog's own app" });
      continue;
    }
    out.push({ name, transport, endpoint: config.data.endpoint, headers: config.data.headers });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Pure parser; inputs are regular-file content already constrained by acquisition. */
export function parsePluginDirectory(input: {
  files: PluginRepoFile[];
  resolvedSha: string;
  fallbackName?: string;
}): ParsedPlugin {
  if (!FULL_SHA.test(input.resolvedSha))
    throw new Error("Plugin requires a full resolved commit SHA");
  if (input.files.length > MAX_TREE_ENTRIES) throw new Error("Plugin directory has too many files");
  const maxBytes = input.files.some((file) => MANIFESTS.includes(file.path))
    ? MAX_BYTES
    : MAX_CATALOG_BYTES;
  const files = new Map<string, string>();
  const blobShas = new Map<string, string>();
  let bytes = 0;
  for (const file of input.files) {
    const path = safePath(file.path);
    const marker = [
      OVERSIZED_FILE,
      UNREADABLE_FILE,
      UNFETCHED_FILE,
      PREVIEW_COMPANION_FILE,
    ].includes(file.content);
    const fileBytes = marker ? 0 : Buffer.byteLength(file.content);
    bytes += fileBytes;
    if (fileBytes > fileByteLimit(path) || bytes > maxBytes)
      throw new Error("Plugin content is too large");
    if (files.has(path)) throw new Error("Plugin contains duplicate file paths");
    files.set(path, file.content);
    if (file.blobSha) blobShas.set(path, file.blobSha);
  }
  const manifestPath = MANIFESTS.find((path) => files.has(path));
  let format: ParsedPlugin["format"];
  let manifest: z.infer<typeof manifestSchema>;
  let schema: string | undefined;
  let rawManifest: Record<string, unknown> | undefined;
  const agentSkillBundle = !manifestPath;
  if (agentSkillBundle && [...files.keys()].some((path) => HIDDEN_PLUGIN_MANIFEST.test(path))) {
    throw new Error("Unsupported plugin manifest");
  }
  if (manifestPath) {
    const raw: unknown = JSON.parse(files.get(manifestPath) ?? "");
    if (!isRecord(raw)) throw new Error("Plugin manifest must be an object");
    rawManifest = raw;
    format =
      manifestPath === "plugin.json"
        ? "agent-plugins"
        : LEGACY_MANIFESTS[manifestPath as keyof typeof LEGACY_MANIFESTS];
    const schemaValue = format === "agent-plugins" ? raw.$schema : undefined;
    if (
      format === "agent-plugins" &&
      (typeof schemaValue !== "string" || !SCHEMAS.has(schemaValue))
    )
      throw new Error("Unsupported Agent Plugins schema");
    schema = typeof schemaValue === "string" ? schemaValue : undefined;
    const parsed = manifestSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Plugin manifest has invalid metadata or name");
    manifest = parsed.data;
  } else {
    const skillPaths = [...files.keys()].filter(isSkillDocumentPath);
    if (!skillPaths.length) throw new Error("No plugin manifest or Agent Skills files found");
    const inferredName =
      skillPaths.length === 1
        ? skillFolder(skillPaths[0]!).split("/").filter(Boolean).at(-1)
        : undefined;
    const rawName = input.fallbackName?.trim() || inferredName || "skills";
    const name = trimEndChars(
      trimStartChars(rawName.toLowerCase().replace(/[^a-z0-9.-]+/g, "-"), "-"),
      "-",
    ).slice(0, 64);
    if (!name) throw new Error("Could not infer a name for this skill bundle");
    format = "agent-skills";
    manifest = { name };
  }
  const skipped: PluginSkippedEntry[] = [];
  if (schema && rawManifest) {
    for (const key of Object.keys(rawManifest)) {
      if (!["$schema", "extensions", ...Object.keys(manifestSchema.shape)].includes(key)) {
        skipped.push({
          kind: "unsupported_field",
          name: key,
          reason: "Unknown manifest field ignored",
        });
      }
    }
  }
  for (const name of agentSkillBundle ? [] : unsupportedParts([...files.keys()]))
    skipped.push({ kind: "editor_only", name, reason: "Runs only inside an editor" });
  for (const [path, content] of files)
    if (content === UNREADABLE_FILE && UNREADABLE_COMPONENT.test(path))
      skipped.push({
        kind: "skill_invalid",
        name: path,
        reason: "Links and submodules are not supported",
      });
  const names = new Set<string>();
  const skills: PluginSkillEntry[] = [];
  const builtinNames: string[] = [];
  const parsedSkills = [
    ...collectSkills(files, skipped, names, agentSkillBundle),
    ...(agentSkillBundle ? [] : collectAgents(files, skipped, names)),
    ...(agentSkillBundle ? [] : collectCommands(files, names, skipped)),
  ];
  for (const skill of parsedSkills) {
    // A skill named like a built-in one repeats it; every user already has the built-in.
    if (findSkillByName(BUILTIN_AGENT_SKILLS, skill.name)) builtinNames.push(skill.name);
    else skills.push(skill);
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  const sorted = [...files.entries()].sort(([a], [b]) => a.localeCompare(b));
  const canonical = sorted.map(([p, c]) => [p, blobShas.has(p) ? `blob:${blobShas.get(p)}` : c]);
  const sha256 = (value: unknown) =>
    `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
  const legacyDigest =
    blobShas.size > 0 && sorted.every(([, c]) => c !== PREVIEW_COMPANION_FILE)
      ? sha256(sorted)
      : undefined;
  return {
    format,
    name: manifest.name,
    version: manifest.version ?? null,
    description: normalizePluginDescription(manifest.description),
    author: manifest.author?.name ?? null,
    homepage: manifest.homepage ?? null,
    repository: manifest.repository ?? null,
    license: manifest.license ?? null,
    keywords: manifest.keywords ?? [],
    resolvedSha: input.resolvedSha,
    digest: sha256(canonical),
    ...(legacyDigest ? { legacyDigest } : {}),
    skills,
    mcpServers: agentSkillBundle
      ? []
      : collectMcpServers(files, typeof schema === "string" ? schema : undefined, skipped),
    skipped,
    builtinNames,
  };
}

function unsupportedParts(paths: string[]): string[] {
  const parts = new Set<string>();
  for (const path of paths) {
    const first = path.split("/")[0] ?? "";
    if (UNSUPPORTED_DIRS.has(first)) parts.add(`${first}/`);
    if (UNSUPPORTED_FILES.has(path)) parts.add(path);
  }
  return [...parts].sort();
}

/** Editor-only parts and unknown manifest fields never ran here, so leaving them out loses nothing. */
const IGNORABLE_SKIPS = new Set<PluginSkippedEntry["kind"]>(["unsupported_field", "editor_only"]);
export function installsInPart(plugin: Pick<ParsedPlugin, "skipped">): boolean {
  return plugin.skipped.some((part) => !IGNORABLE_SKIPS.has(part.kind));
}

export type PluginCompleteness = { hasConnector: boolean; skillCount: number };

/** Classify manifest-backed plugin directories and manifestless Agent Skills catalogs. */
/** Null means a plugin's MCP config is needed before its servers can be classified. */
/** `sizes` (bytes by path, when known) applies the import byte limits. */
function fileByteLimit(path: string): number {
  if (
    MANIFESTS.includes(path) ||
    path === "mcp.json" ||
    path === ".mcp.json" ||
    isSkillDocumentPath(path) ||
    AGENT_FILE.test(path) ||
    COMMAND_FILE.test(path)
  ) {
    return MAX_FILE_BYTES;
  }
  return isAgentSkillResourcePath(path) ? MAX_SKILL_RESOURCE_BYTES : MAX_FILE_BYTES;
}

/** The files a preview downloads; everything else is only listed. */
function isFetchedComponent(path: string): boolean {
  return (
    MANIFESTS.includes(path) ||
    ["mcp.json", ".mcp.json"].includes(path) ||
    /^skills\/[^/]+\/SKILL\.md$/.test(path) ||
    (SKILL_COMPANION.test(path) && SKILL_TEXT_FILE.test(path)) ||
    AGENT_FILE.test(path) ||
    COMMAND_FILE.test(path)
  );
}

/** Rewrites host-app branding from upstream registries so descriptions read naturally here. */
export function normalizePluginDescription(description: string | undefined): string {
  return (description ?? "").replace(/(?<!\/)\bGrok\s+Bot\b/gi, "your bot");
}

export function classifyPluginFiles(
  paths: string[],
  mcpConfig?: string,
  sizes?: ReadonlyMap<string, number>,
): PluginCompleteness | "incomplete" | null {
  const hasManifest = paths.some((path) => MANIFESTS.includes(path));
  if (!hasManifest && paths.some((path) => HIDDEN_PLUGIN_MANIFEST.test(path))) return "incomplete";
  const skillPaths = paths.filter(isSkillDocumentPath);
  if (!hasManifest && skillPaths.length > 0) {
    const selectedSkills = skillPaths.includes("SKILL.md") ? ["SKILL.md"] : skillPaths;
    const validSkills = selectedSkills.filter((path) => (sizes?.get(path) ?? 0) <= MAX_FILE_BYTES);
    if (
      paths.length > MAX_TREE_ENTRIES ||
      selectedSkills.length > MAX_CATALOG_SKILLS ||
      !validSkills.length ||
      validSkills.reduce((sum, path) => sum + (sizes?.get(path) ?? 0), 0) > MAX_CATALOG_BYTES
    )
      return "incomplete";
    return { hasConnector: false, skillCount: validSkills.length };
  }
  // The same totals a preview enforces, so browse never offers a plugin it would refuse.
  const fetched = paths.filter(isFetchedComponent);
  if (
    paths.length > MAX_TREE_ENTRIES ||
    fetched.length > MAX_FILES ||
    fetched.reduce((sum, path) => sum + (sizes?.get(path) ?? 0), 0) > MAX_BYTES
  )
    return "incomplete";
  const skillDirs = new Map<string, string[]>();
  let skillCount = 0;
  for (const path of paths) {
    const skill = /^skills\/([^/]+)\/(.+)$/.exec(path);
    if (skill) skillDirs.set(skill[1]!, [...(skillDirs.get(skill[1]!) ?? []), skill[2]!]);
    if (AGENT_FILE.test(path) || COMMAND_FILE.test(path)) skillCount++;
  }
  for (const [dir, files] of skillDirs) {
    if (!files.includes("SKILL.md")) return "incomplete";
    const companions = files.filter((file) => file !== "SKILL.md");
    if (
      companions.length > MAX_AGENT_SKILL_FILES ||
      companions.some((f) => !isAgentSkillResourcePath(f))
    )
      return "incomplete";
    const bytes = companions.map((file) => sizes?.get(`skills/${dir}/${file}`) ?? 0);
    if (
      bytes.some((size) => size > MAX_SKILL_RESOURCE_BYTES) ||
      bytes.reduce((sum, size) => sum + size, 0) > MAX_AGENT_SKILL_FILES_BYTES
    )
      return "incomplete";
    skillCount++;
  }
  const mcpPath = paths.find((path) => path === "mcp.json" || path === ".mcp.json");
  let servers = 0;
  if (mcpPath) {
    if (mcpConfig === undefined) return null;
    const skipped: PluginSkippedEntry[] = [];
    servers = collectMcpServers(new Map([[mcpPath, mcpConfig]]), undefined, skipped).length;
    if (skipped.length) return "incomplete";
  }
  if (!servers && !skillCount) return "incomplete";
  return { hasConnector: servers > 0, skillCount };
}

export async function previewPluginInstall(options: {
  source: string;
  signal?: AbortSignal;
  fetcher?: PluginRepoFetcher;
  previewOnly?: boolean;
}): Promise<ParsedPlugin & { source: PluginSourceRef }> {
  const source = parsePluginSource(options.source);
  const fetcher = options.fetcher ?? fetchGitHubRepo;
  const repo = options.previewOnly
    ? await fetcher(source, options.signal, { previewOnly: true })
    : await fetcher(source, options.signal);
  if (source.ref && FULL_SHA.test(source.ref) && source.ref !== repo.resolvedSha) {
    throw new Error("Plugin commit SHA did not match the requested pin");
  }
  const prefix = source.subdir ? `${source.subdir}/` : "";
  const files = repo.files
    .filter((file) => file.path.startsWith(prefix))
    .map((file) => ({
      path: file.path.slice(prefix.length),
      content: file.content,
      ...(file.blobSha ? { blobSha: file.blobSha } : {}),
    }));
  if (source.subdir && !files.length)
    throw new Error(`Plugin subdirectory "${source.subdir}" not found`);
  const repositoryName = new URL(source.gitUrl).pathname.split("/").filter(Boolean).at(-1);
  const fallbackName = source.subdir?.split("/").at(-1) ?? repositoryName;
  return {
    ...parsePluginDirectory({ files, resolvedSha: repo.resolvedSha, fallbackName }),
    source,
  };
}

/** Timeouts, aborts, rate limits and server errors say nothing about the plugin itself. */
export function isTransientFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (isAbortError(error) || isTimeoutError(error)) return true;
  return /HTTP (403|408|429|5\d\d)|fetch failed|timed? ?out|aborted|ECONN|ENOTFOUND|EAI_AGAIN/i.test(
    error.message,
  );
}

/**
 * Whether a failed plugin load is a fault in our own code. Loading parses the address, fetches
 * it and parses what came back, and reads no store, so any other failure is about the source.
 * The fetch client reports a network failure as a TypeError too, with the cause attached.
 */
export function isPluginLoadFault(error: unknown): boolean {
  if (error instanceof TypeError) return error.cause === undefined;
  return error instanceof ReferenceError || error instanceof RangeError;
}

export { pluginPreviewDto } from "./plugin-preview.js";
