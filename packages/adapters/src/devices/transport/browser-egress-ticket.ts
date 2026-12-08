import { createHmac, timingSafeEqual } from "node:crypto";
import { BrowserEgressApproval, Id } from "@rakazo/contracts";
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
  const key = createHmac("sha256", secret).update("rakazo:paired-browser-egress:v1").digest();
  const mac = (payload: string) => createHmac("sha256", key).update(payload).digest();
  return {
    sign(ticket: BrowserEgressTicket) {
      const encoded = Buffer.from(JSON.stringify(ticket)).toString("base64url");
      return `${encoded}.${mac(encoded).toString("base64url")}`;
    },
    verify(header: string | undefined, now = Date.now()) {
      const match = /^Bearer ([\w-]{1,7500})\.([\w-]{43})$/.exec(header ?? "");
      if (!match) return undefined;
      const encoded = match[1]!;
      const signature = match[2]!;
      const supplied = Buffer.from(signature, "base64url");
      if (supplied.length !== 32 || !timingSafeEqual(supplied, mac(encoded))) return undefined;
      try {
        const { data } = ticketSchema.safeParse(
          JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
        );
        if (data && (data.kind === "browser" || data.expiresAt > now)) return data;
      } catch {
        // A malformed credential never authorizes an upgrade.
      }
      return undefined;
    },
  };
}
