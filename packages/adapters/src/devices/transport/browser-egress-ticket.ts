import { BrowserEgressApproval, Id } from "@rakazo/contracts";
import { deriveKey, signedToken } from "@rakazo/core/node/signed-token";
import { z } from "zod";

const browserTicket = BrowserEgressApproval.extend({
  kind: z.literal("browser"),
  userId: Id,
  spaceId: Id,
  botId: Id,
  runId: Id,
  fence: z.number().int().nonnegative(),
});

const desktopTicket = z.object({
  kind: z.literal("desktop"),
  id: z.uuid(),
  address: z.url({ protocol: /^https?$/ }),
  expiresAt: z.number().int(),
});

const ticketSchema = z.discriminatedUnion("kind", [browserTicket, desktopTicket]);
export type BrowserEgressTicket = z.infer<typeof ticketSchema>;

export const BROWSER_EGRESS_INTERNAL_PATH = "/internal/user-devices/browser-egress";
export const BROWSER_EGRESS_SETUP_MS = 12_000;

export function browserEgressTickets(secret: string) {
  const tickets = signedToken(
    deriveKey(secret, "rakazo:paired-browser-egress:v1"),
    ticketSchema,
    (ticket) => (ticket.kind === "desktop" ? ticket.expiresAt : undefined),
  );
  return {
    sign: tickets.sign,
    verify(header: string | undefined, now = Date.now()) {
      const match = /^Bearer ([\w-]{1,7500}\.[\w-]{43})$/.exec(header ?? "");
      return (match && tickets.verify(match[1]!, now)) ?? undefined;
    },
  };
}
