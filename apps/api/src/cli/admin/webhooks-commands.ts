import type { IngressProvider } from "@rakazo/adapter-kit";
import { createIngressProvider } from "@rakazo/adapters";
import { botInboundUrl } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import type { AdminCommand, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

const PROBE_TIMEOUT_MS = 10_000;

/** The body the app's own flood refusal carries; a proxy in front of it can answer 429 without it. */
const TOO_MANY_REQUESTS_BODY = '"error":"Too many requests"';

export const webhooksCheckCommand: AdminCommand = {
  path: ["webhooks", "check"],
  usage: "",
  flags: [],
  parse: (args) => (args.length ? null : (context) => webhooksCheck(ingress(), context.signal)),
};

export const webhooksUnpublishCommand: AdminCommand = {
  path: ["webhooks", "unpublish"],
  usage: "",
  flags: [],
  parse: (args) =>
    args.length
      ? null
      : async (context) => {
          const provider = ingress();
          if (!provider.describe().canUnpublish) {
            throw new AdminCommandError(
              "Rakazo does not run this tunnel: stop it or its port forward yourself",
            );
          }
          await provider.unpublish(context.signal);
          return {
            text: `Unpublished ${provider.publicOrigin} until the API next starts. Unset INGRESS_PROVIDER to keep it off.`,
            json: { origin: provider.publicOrigin, published: false },
          };
        },
};

function ingress(): IngressProvider {
  const provider = createIngressProvider();
  if (!provider) throw new AdminCommandError("INGRESS_PROVIDER is not set: nothing is published");
  return provider;
}

/**
 * Prints the public address and whether a request through it reaches this instance: an unknown
 * bot's webhook answers 401 from the app, an address over its request budget answers the app's
 * own 429, and any other path answers the ingress's own 404.
 */
export async function webhooksCheck(
  provider: IngressProvider,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<AdminResult> {
  const origin = provider.publicOrigin;
  const status = await provider
    .status(deadlineSignal(PROBE_TIMEOUT_MS, signal))
    .catch((error: unknown) => ({
      published: false as const,
      reason: error instanceof Error ? error.message : String(error),
    }));
  const probe = async (url: string, method: string) => {
    try {
      const response = await fetcher(url, {
        method,
        redirect: "manual",
        signal: deadlineSignal(PROBE_TIMEOUT_MS, signal),
      });
      // A proxy in front of the app can answer 429 too, so the body has to say the app answered:
      // only its own flood refusal counts as proof the request arrived.
      const body = response.status === 429 ? await response.text() : "";
      return { status: response.status, appAnswered: body.includes(TOO_MANY_REQUESTS_BODY) };
    } catch (error) {
      return { status: error instanceof Error ? error.message : String(error), appAnswered: false };
    }
  };
  const [webhook, other] = await Promise.all([
    probe(botInboundUrl(origin, "ingress-check", "webhook"), "POST"),
    probe(`${origin}/api/auth/capabilities`, "GET"),
  ]);
  // 401 is the app refusing the probe's unknown bot; 429 counts only with the app's own body.
  const reaches = webhook.status === 401 || (webhook.status === 429 && webhook.appAnswered);
  const refuses = other.status === 404;
  const lines = [
    origin,
    `Provider: ${provider.describe().id}, ${status.published ? "published" : `not published (${status.reason})`}`,
    `Webhook route: ${reaches ? "reaches this instance" : `did not reach it (${webhook.status})`}`,
    `Other paths: ${refuses ? "refused" : `not refused (${other.status})`}`,
  ];
  const ok = status.published && reaches && refuses;
  if (!ok) throw new AdminCommandError(lines.join("\n"));
  return {
    text: lines.join("\n"),
    json: { origin, provider: provider.describe().id, published: true, reaches, refuses },
  };
}
