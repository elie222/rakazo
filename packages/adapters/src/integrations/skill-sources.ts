import type { SkillPreview, SkillSourceInput } from "@rakazo/contracts";
import { SKILL_ARCHIVE_BYTES } from "@rakazo/contracts";
import {
  AGENT_IMPORT_ARCHIVE_LIMITS,
  buildSkillMd,
  ClientError,
  containsRandomToken,
  isTimeoutError,
  looksLikeCredential,
  openAgentImportArchive,
  parseSkillMd,
} from "@rakazo/core";
import { z } from "zod";
import { fetchSafeWebBytes, isBlockedHostname, WebHttpError } from "../web/web-ssrf.js";

const MAX_SKILLS = 100;
const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
const store = z.object({
  skills: z.array(z.object({ content: z.string().max(100_000) })).max(MAX_SKILLS),
});

function invalid(message: string) {
  return new ClientError("BAD_REQUEST", message);
}

export function skillStoreUrl(value: string) {
  if (!URL.canParse(value) || /[?#\\\s]/.test(value))
    throw invalid("Enter an HTTPS URL without credentials, query parameters or fragments.");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    throw invalid("Use HTTPS on the standard port and enter the token separately.");
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    throw invalid("Enter a valid URL path.");
  }
  if (
    url.href.length > 2048 ||
    path.includes("%") ||
    looksLikeCredential(url.href) ||
    looksLikeCredential(path) ||
    path.split("/").some(containsRandomToken)
  )
    throw invalid("Use a store URL without access tokens.");
  if (isBlockedHostname(url.hostname))
    throw invalid("Use a publicly reachable server or upload a ZIP.");
  return url.href;
}

function documents(bytes: Uint8Array, subdir?: string) {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b)
    throw invalid("Choose a ZIP containing SKILL.md files.");
  const archive = openAgentImportArchive(
    bytes,
    {
      ...AGENT_IMPORT_ARCHIVE_LIMITS,
      archiveBytes: SKILL_ARCHIVE_BYTES,
      entries: 10000,
      fileBytes: 400_000,
      readBytes: MAX_CONTENT_BYTES,
    },
    { findHome: false, keepTexts: false },
  );
  const paths = archive.paths.filter((path) => {
    if (!/(^|\/)SKILL\.md$/.test(path) || path.startsWith("__MACOSX/")) return false;
    return !subdir || path.slice(path.indexOf("/") + 1).startsWith(`${subdir}/`);
  });
  if (paths.length > MAX_SKILLS) throw invalid("Choose a folder with at most 100 skills.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return paths.map((path) => decoder.decode(archive.readBytes(path)));
}

export async function previewSkillSource(
  input: SkillSourceInput,
  signal?: AbortSignal,
  fetchBytes = fetchSafeWebBytes,
): Promise<SkillPreview[]> {
  let contents: string[];
  try {
    if ("archive" in input) {
      contents = documents(Buffer.from(input.archive, "base64"));
    } else {
      const url = new URL(skillStoreUrl(input.url));
      const [{ githubSource }, { gitlabSource }] = await Promise.all([
        import("../providers/skill-source/github/source.js"),
        import("../providers/skill-source/gitlab/source.js"),
      ]);
      const request = githubSource(url) ?? gitlabSource(url);
      const { body } = await fetchBytes(request?.url ?? url.href, {
        signal,
        maxBytes: SKILL_ARCHIVE_BYTES,
        allowedPorts: [443],
        headers: {
          accept: "*/*",
          ...(input.token ? { authorization: `Bearer ${input.token}` } : {}),
        },
        maxRedirects: request?.redirectOrigin ? 1 : 0,
        allowRedirect: (next) =>
          next.origin === request?.redirectOrigin && !next.username && !next.password,
      });
      contents =
        body[0] === 0x50 || request
          ? documents(body, request?.subdir)
          : store
              .parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)))
              .skills.map((skill) => skill.content);
    }
  } catch (error) {
    if (error instanceof ClientError || signal?.aborted) throw error;
    if (
      isTimeoutError(error) ||
      (error instanceof WebHttpError && (error.status >= 500 || error.status === 429))
    ) {
      throw new ClientError(
        "SERVICE_UNAVAILABLE",
        "The skill source is unavailable. Try again later.",
      );
    }
    throw invalid(
      "Could not read the skill source. Check the URL, access token or ZIP (8 MB maximum).",
    );
  }
  if (!contents.length) throw invalid("No SKILL.md files found.");
  const names = new Set<string>();
  let size = 0;
  let outputSize = 0;
  return contents.map((content) => {
    size += Buffer.byteLength(content);
    if (size > MAX_CONTENT_BYTES || content.length > 100_000 || content.includes("\0"))
      throw invalid("Skill content exceeds the import limits or contains invalid text.");
    const parsed = parseSkillMd(content);
    if ("error" in parsed)
      throw invalid("Each SKILL.md needs valid frontmatter with a name and description.");
    const key = parsed.name.toLowerCase();
    if (names.has(key)) throw invalid("Duplicate skill names. Choose a smaller folder.");
    names.add(key);
    const normalized = buildSkillMd(parsed);
    outputSize += Buffer.byteLength(normalized);
    if (outputSize > MAX_CONTENT_BYTES) throw invalid("The formatted skills exceed 2 MiB.");
    if (
      [content, normalized, parsed.name, parsed.description].some(
        (text) =>
          looksLikeCredential(text) ||
          ("token" in input && input.token && text.includes(input.token)),
      )
    )
      throw invalid("Remove credentials from skill content before importing.");
    if (normalized.includes("\0")) throw invalid("A skill contains invalid text.");
    if (normalized.length > 100_000) throw invalid("A skill exceeds 100,000 characters.");
    return { name: parsed.name, description: parsed.description, content: normalized };
  });
}
