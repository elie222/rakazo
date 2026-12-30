import type { APIRoute } from "astro";
import { mcpServerCard } from "../../../agent-integration";

export const GET: APIRoute = () => Response.json(mcpServerCard);
