import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id } from "../ids.js";
import { tryParseUrl } from "../text/try-parse-url.js";
import { otherSiteOrigin } from "./vault-items.js";

const signInPage = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (site) => {
      const url = tryParseUrl(site);
      return Boolean(url && url.protocol === "https:" && !url.port);
    },
    { message: "Protected sign-in requires an HTTPS site on port 443" },
  );

export const OrganizationLoginOrigin = signInPage.transform((site, ctx) => {
  const origin = otherSiteOrigin(site);
  if (origin) return origin;
  ctx.addIssue({ code: "custom", message: "Enter an HTTPS site without credentials" });
  return z.NEVER;
});

const loginName = z.string().trim().min(1).max(100);
const botIds = z.array(Id).max(100);
const loginId = z.object({ loginId: Id });
const login = z.object({
  id: Id,
  origin: z.string(),
  name: loginName,
  botIds,
  hasSession: z.boolean(),
});
const controlName = z.string().trim().min(1).max(300);
export const organizationVaultRpc = {
  settings: oc.output(
    z.object({
      signInAvailable: z.boolean(),
      agents: z.array(z.object({ id: Id, name: z.string() })),
      logins: z.array(login),
    }),
  ),
  signIn: oc
    .input(
      loginId
        .extend({
          url: signInPage,
          usernameLabel: controlName,
          username: z.string().min(1).max(4096),
          passwordLabel: controlName,
          password: z.string().min(1).max(4096),
          submitLabel: controlName,
          successHeading: controlName,
        })
        .strict(),
    )
    .output(login),
  revokeSession: oc.input(loginId).output(login),
  list: oc.output(z.array(login)),
  create: oc
    .input(z.object({ origin: OrganizationLoginOrigin, name: loginName, botIds }))
    .output(login),
  setAgents: oc.input(loginId.extend({ botIds, expectedBotIds: botIds.optional() })).output(login),
  remove: oc.input(loginId).output(z.object({ ok: z.literal(true) })),
};
