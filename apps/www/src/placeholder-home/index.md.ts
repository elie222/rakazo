import type { APIRoute } from "astro";
import { markdownResponse } from "../agent-content";
import { SITE_DESCRIPTION } from "../site";

export const GET: APIRoute = ({ request }) =>
  markdownResponse(
    `# Rakazo\n\n${SITE_DESCRIPTION}\n\n- [Docs](/docs/)\n- [Changelog](/changelog/)\n`,
    request.method,
  );
