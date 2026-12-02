import { connectorKindFromToolName } from "@rakazo/core";
import { normalizedHttpUrl, registrableDomain } from "@rakazo/core/egress";

/**
 * A file host named for its provider (`example-attachments.com`) still belongs to that provider.
 * The role is the whole remainder of the label, so a lookalike (`example-evil.com`) does not match.
 */
const PROVIDER_FILE_HOST_ROLES = new Set([
  "assets",
  "attachments",
  "cdn",
  "content",
  "downloads",
  "files",
  "media",
  "static",
  "storage",
  "usercontent",
]);

const MAX_RESULT_NODES = 4_000;
const MAX_TRUSTED_URLS = 32;

function providerSlug(provider: string): string {
  return provider.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Whether `url` is on that connector's own site. The registrable domain's label is the provider,
 * or the provider plus one file-host role. A shared-host tenant (`provider.github.io`) and a
 * lookalike prefix are someone else's site.
 */
export function hostBelongsToProvider(url: string, provider: string): boolean {
  const slug = providerSlug(provider);
  if (!slug) return false;
  const normalized = normalizedHttpUrl(url);
  if (!normalized) return false;
  let hostname: string;
  try {
    hostname = new URL(normalized).hostname;
  } catch {
    return false;
  }
  const label = registrableDomain(hostname)?.split(".")[0];
  if (!label) return false;
  if (label === slug) return true;
  if (slug.length < 3 || !label.startsWith(`${slug}-`)) return false;
  return PROVIDER_FILE_HOST_ROLES.has(label.slice(slug.length + 1));
}

/**
 * Exact http(s) URLs a connector result gives as their own values, on that provider's host.
 * A URL inside a sentence, including one copied from a task description, is left out.
 */
export function urlsFromConnectorResult(result: unknown, provider: string): string[] {
  const found: string[] = [];
  let nodes = 0;
  const visit = (value: unknown) => {
    if (found.length >= MAX_TRUSTED_URLS || nodes >= MAX_RESULT_NODES) return;
    nodes += 1;
    if (typeof value === "string") {
      const url = normalizedHttpUrl(value.trim());
      if (!url || value.trim() !== url || !hostBelongsToProvider(url, provider)) return;
      if (!found.includes(url)) found.push(url);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value && typeof value === "object") {
      for (const item of Object.values(value)) visit(item);
    }
  };
  visit(result);
  return found;
}

/** Remember exact URLs this connector result returned on its own provider's host. */
export function rememberConnectorResultUrls(
  ctx: {
    trust?: { connectorResultUrls?: Set<string> };
    tools?: { connectedPlugins?: readonly { provider: string }[] };
  },
  call: { name: string; connectorCall: { route?: { toolName?: string } } },
  result: unknown,
): void {
  const trusted = ctx.trust?.connectorResultUrls;
  if (!trusted) return;
  const providers = ctx.tools?.connectedPlugins?.map((plugin) => plugin.provider) ?? [];
  const provider = connectorKindFromToolName(
    call.connectorCall.route?.toolName ?? call.name,
    providers,
  );
  for (const url of urlsFromConnectorResult(result, provider)) trusted.add(url);
}
