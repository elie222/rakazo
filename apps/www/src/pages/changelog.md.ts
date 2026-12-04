import type { APIRoute } from "astro";
import changelog from "../../../../CHANGELOG.md?raw";
import { markdownResponse } from "../agent-content";
import { rewriteRepoLinks } from "../docs-links";

/** The repository's own release notes, for bots that answer what changed in a version. */
export const GET: APIRoute = ({ request }) =>
  markdownResponse(rewriteRepoLinks(changelog, "CHANGELOG.md"), request.method);
