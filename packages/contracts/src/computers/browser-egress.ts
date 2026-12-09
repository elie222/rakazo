import * as z from "zod";
import { ipVersion, isCloudMetadataHost, isInternalHostname } from "../clients/network-host.js";
import { Id } from "../ids.js";

const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const PUBLIC_DNS_NAME = new RegExp(`^(?:${DNS_LABEL}\\.)+${DNS_LABEL}$`);

/** Exact DNS names. Reject names the URL parser would treat as an IP address. */
export const BrowserEgressHost = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine(
    (name) =>
      PUBLIC_DNS_NAME.test(name) &&
      ipVersion(name) === 0 &&
      !isInternalHostname(name) &&
      !isCloudMetadataHost(name) &&
      URL.parse(`https://${name}`)?.hostname === name,
    { error: "Enter a website hostname, such as www.example.com" },
  );

/** Empty means all public HTTPS sites; non-empty restricts routing to the listed hostnames. */
export const BrowserEgressHosts = z.array(BrowserEgressHost).max(20);
export const BrowserEgressSettings = z.object({
  deviceId: Id,
  hosts: BrowserEgressHosts,
});
export type BrowserEgressSettings = z.infer<typeof BrowserEgressSettings>;

const browserEgressRevision = z.uuid();
export const BrowserEgressConsentProof = z.object({
  expectedRevision: browserEgressRevision.nullable(),
  nonce: z.uuid(),
});
export type BrowserEgressConsentProof = z.infer<typeof BrowserEgressConsentProof>;
export const BrowserEgressApproval = BrowserEgressSettings.extend({
  revision: browserEgressRevision,
  consent: BrowserEgressConsentProof,
});
export type BrowserEgressApproval = z.infer<typeof BrowserEgressApproval>;
export const BrowserEgressConsent = z.object({
  name: z.string().min(1),
  revision: browserEgressRevision.nullable(),
  setting: BrowserEgressApproval.nullish(),
});
export const BrowserEgressActivation = BrowserEgressConsentProof.extend({
  hosts: BrowserEgressHosts,
});
