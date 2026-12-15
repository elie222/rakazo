import { parsePluginSource } from "../../../integrations/plugin-source.js";
import type { SkillSourceRequest } from "../../../integrations/skill-source-request.js";
import { skillFolder, skillRef } from "../../../integrations/skill-source-request.js";

export function githubSource(url: URL): SkillSourceRequest | undefined {
  if (url.hostname !== "github.com") return;
  if (/^\/[^/]+\/[^/]+\/(raw|archive|releases)\//.test(url.pathname)) return;
  const tree = /^(\/[^/]+\/[^/]+)\/tree\/([^/]+)(?:\/(.+))?$/.exec(url.pathname.replace(/\/$/, ""));
  const repo = new URL(url);
  if (tree?.[1]) repo.pathname = tree[1];
  const { gitUrl, ref: suffix } = parsePluginSource(repo.href);
  const ref = tree?.[2] ? skillRef(tree[2]) : suffix;
  return {
    url: `https://api.github.com/repos${new URL(gitUrl).pathname}/zipball/${encodeURIComponent(ref ?? "HEAD")}`,
    subdir: skillFolder(tree?.[3]?.split("/") ?? []),
    redirectOrigin: "https://codeload.github.com",
  };
}
