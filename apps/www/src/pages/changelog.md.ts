import { getCollection } from "astro:content";
import type { APIRoute } from "astro";
import { markdownResponse } from "../agent-content";

/** The repository's own release notes, for bots that answer what changed in a version. */
export const GET: APIRoute = async ({ request }) => {
  const [entry] = await getCollection("changelog");
  return markdownResponse(entry?.body ?? "", request.method);
};
