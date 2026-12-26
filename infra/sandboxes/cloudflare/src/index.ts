import { env } from "cloudflare:workers";

export { Computer } from "./computer.ts";

const encoder = new TextEncoder();

async function authorized(request: Request): Promise<boolean> {
  if (!env.RAKAZO_TOKEN) return false;
  const digest = (value: string) => crypto.subtle.digest("SHA-256", encoder.encode(value));
  const [given, expected] = await Promise.all([
    digest(request.headers.get("Authorization") ?? ""),
    digest(`Bearer ${env.RAKAZO_TOKEN}`),
  ]);
  return crypto.subtle.timingSafeEqual(given, expected);
}

/** Rakazo names the computer in a header, so a screen's own paths reach it unchanged. */
export default {
  async fetch(request): Promise<Response> {
    if (!(await authorized(request))) return new Response("Unauthorized", { status: 401 });
    const name = request.headers.get("X-Rakazo-Computer") ?? "";
    if (!/^rakazo-[0-9a-f]{16}$/.test(name)) return new Response("Bad computer", { status: 400 });
    return env.COMPUTERS.getByName(name).fetch(request);
  },
} satisfies ExportedHandler;
