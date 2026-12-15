import { ClientError } from "@rakazo/core";
import type { SkillSourceRequest } from "../../../integrations/skill-source-request.js";
import { skillFolder, skillRef } from "../../../integrations/skill-source-request.js";

export function gitlabSource(url: URL): SkillSourceRequest | undefined {
  const [project, route] = url.pathname
    .slice(1)
    .replace(/\/$/, "")
    .split(/\/-\/(.*)/s);
  if (url.pathname.startsWith("/api/v4/") || (route !== undefined && !route.startsWith("tree/")))
    return;
  if (url.hostname === "gitlab.com" || route !== undefined || project?.endsWith(".git")) {
    const tree = route?.slice("tree/".length);
    const path = project?.replace(/\.git$/, "");
    if (!path || !/^[\w.-]+(?:\/[\w.-]+)+$/.test(path))
      throw new ClientError("BAD_REQUEST", "Enter a GitLab project URL.");
    const [ref, ...folders] = tree?.split("/") ?? [];
    const archive = new URL(
      `/api/v4/projects/${encodeURIComponent(path)}/repository/archive.zip`,
      url,
    );
    if (ref) archive.searchParams.set("sha", skillRef(ref));
    return {
      url: archive.href,
      subdir: skillFolder(folders),
    };
  }
}
