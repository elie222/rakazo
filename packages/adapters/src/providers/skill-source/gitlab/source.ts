import { ClientError } from "@rakazo/core";
import { safePath } from "../../../integrations/plugin-source.js";
import type { SkillSourceRequest } from "../../../integrations/skill-source-request.js";
import { skillFolder } from "../../../integrations/skill-source-request.js";

export function gitlabSource(url: URL): SkillSourceRequest | undefined {
  if (
    url.pathname.includes("/-/raw/") ||
    url.pathname.includes("/-/archive/") ||
    url.pathname.startsWith("/api/v4/")
  )
    return;
  if (
    url.hostname === "gitlab.com" ||
    url.pathname.includes("/-/tree/") ||
    /\.git\/?$/.test(url.pathname)
  ) {
    const [project, tree] = url.pathname
      .slice(1)
      .replace(/\/$/, "")
      .split(/\/-\/tree\/(.*)/s);
    const path = project?.replace(/\.git$/, "");
    if (!path || !/^[\w.-]+(?:\/[\w.-]+)+$/.test(path))
      throw new ClientError("BAD_REQUEST", "Enter a GitLab project URL.");
    const [ref, ...folders] = tree?.split("/") ?? [];
    const archive = new URL(
      `/api/v4/projects/${encodeURIComponent(path)}/repository/archive.zip`,
      url,
    );
    if (ref) archive.searchParams.set("sha", safePath(ref));
    return {
      url: archive.href,
      subdir: skillFolder(folders),
    };
  }
}
