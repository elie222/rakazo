import type { APIRoute } from "astro";
import { apiCatalog } from "../../agent-integration";

export const GET: APIRoute = () =>
  new Response(JSON.stringify(apiCatalog), {
    headers: { "Content-Type": "application/linkset+json" },
  });
